import { unauthenticated } from "../shopify.server";

/**
 * API endpoint for uploading customer attachments to Shopify's Files CDN.
 *
 * The file itself never passes through this server (or the app proxy), so
 * large images are not limited by proxy request size. Flow:
 * 1. step "stage": storefront sends file name/type/size; we request a staged
 *    upload target from Shopify and return it
 * 2. Storefront uploads the file directly to the staged URL (Shopify's
 *    upload storage allows cross-origin POSTs)
 * 3. step "finalize": storefront sends the staged resourceUrl; we create the
 *    file in Shopify's Files and return the CDN URL to store as a line item
 *    property
 *
 * Requests without a step but with base64 fileData use the legacy flow
 * (server uploads on the client's behalf), kept for storefronts still running
 * a cached older script.
 *
 * Constraints:
 * - File types: PNG, JPG, JPEG only
 * - Max size: 10MB (also enforced by the staged upload policy via fileSize)
 */

const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB
const ALLOWED_TYPES = ['image/png', 'image/jpeg', 'image/jpg'];
const ALLOWED_EXTENSIONS = ['png', 'jpg', 'jpeg'];
// fileCreate will fetch whatever originalSource we pass, so only accept URLs
// that point at Shopify's own staged upload storage.
const STAGED_UPLOAD_HOSTS = ['shopify-staged-uploads.storage.googleapis.com'];

// Handle CORS preflight requests
export const loader = async ({ request }) => {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: getCorsHeaders(),
    });
  }

  return jsonResponse({ error: "Method not allowed" }, 405);
};

export const action = async ({ request }) => {
  if (request.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  try {
    const body = await request.json();

    if (body.step === "stage") return await handleStage(body);
    if (body.step === "finalize") return await handleFinalize(body);
    if (body.fileData) return await handleLegacyUpload(body);

    return jsonResponse({ error: "Invalid request" }, 400);
  } catch (error) {
    console.error("Error uploading attachment:", error);
    return jsonResponse({
      error: "Internal server error",
      details: error.message
    }, 500);
  }
};

// Step 1: validate file metadata and return a staged upload target
async function handleStage({ shop, fileName, fileType, fileSize }) {
  if (!shop || !fileName || !fileType || !fileSize) {
    return jsonResponse({
      error: "Missing required fields: shop, fileName, fileType, fileSize"
    }, 400);
  }

  const validationError = validateFile(fileName, fileType, Number(fileSize));
  if (validationError) return jsonResponse({ error: validationError }, 400);

  const { admin } = await unauthenticated.admin(shop);
  const uniqueFileName = `cushion-attachment-${Date.now()}-${fileName}`;

  const staged = await createStagedTarget(admin, uniqueFileName, fileType, Number(fileSize));
  if (staged.error) return jsonResponse(staged.error, 500);

  return jsonResponse({
    success: true,
    url: staged.target.url,
    resourceUrl: staged.target.resourceUrl,
    parameters: staged.target.parameters,
  });
}

// Step 3: create the file in Shopify Files from the uploaded staged resource
async function handleFinalize({ shop, resourceUrl }) {
  if (!shop || !resourceUrl) {
    return jsonResponse({ error: "Missing required fields: shop, resourceUrl" }, 400);
  }

  if (!isStagedUploadUrl(resourceUrl)) {
    return jsonResponse({ error: "Invalid resourceUrl" }, 400);
  }

  const { admin } = await unauthenticated.admin(shop);
  const result = await createFileAndGetUrl(admin, resourceUrl);
  if (result.error) return jsonResponse(result.error, 500);

  return jsonResponse({ success: true, ...result });
}

// Legacy: client sends the whole file as base64 and the server uploads it
async function handleLegacyUpload({ shop, fileName, fileType, fileData }) {
  if (!shop || !fileName || !fileType || !fileData) {
    return jsonResponse({
      error: "Missing required fields: shop, fileName, fileType, fileData"
    }, 400);
  }

  const base64Data = fileData.replace(/^data:image\/\w+;base64,/, '');
  const fileBuffer = Buffer.from(base64Data, 'base64');

  const validationError = validateFile(fileName, fileType, fileBuffer.length);
  if (validationError) return jsonResponse({ error: validationError }, 400);

  const { admin } = await unauthenticated.admin(shop);
  const uniqueFileName = `cushion-attachment-${Date.now()}-${fileName}`;

  const staged = await createStagedTarget(admin, uniqueFileName, fileType, fileBuffer.length);
  if (staged.error) return jsonResponse(staged.error, 500);

  console.log(`Uploading file to staged URL...`);

  const formData = new FormData();

  // Add all parameters from Shopify first
  for (const param of staged.target.parameters) {
    formData.append(param.name, param.value);
  }

  // Add the file last
  const blob = new Blob([fileBuffer], { type: fileType });
  formData.append('file', blob, uniqueFileName);

  const uploadResponse = await fetch(staged.target.url, {
    method: 'POST',
    body: formData,
  });

  if (!uploadResponse.ok) {
    const errorText = await uploadResponse.text();
    console.error("Upload failed:", errorText);
    return jsonResponse({
      error: "Failed to upload file to Shopify",
      details: errorText.substring(0, 200)
    }, 500);
  }

  const result = await createFileAndGetUrl(admin, staged.target.resourceUrl);
  if (result.error) return jsonResponse(result.error, 500);

  return jsonResponse({ success: true, ...result, fileName: uniqueFileName });
}

function validateFile(fileName, fileType, fileSize) {
  if (!ALLOWED_TYPES.includes(String(fileType).toLowerCase())) {
    return "Invalid file type. Only PNG, JPG, and JPEG are allowed.";
  }

  const extension = String(fileName).split('.').pop()?.toLowerCase();
  if (!extension || !ALLOWED_EXTENSIONS.includes(extension)) {
    return "Invalid file extension. Only .png, .jpg, and .jpeg are allowed.";
  }

  if (!Number.isFinite(fileSize) || fileSize <= 0) {
    return "Invalid file size.";
  }

  if (fileSize > MAX_FILE_SIZE) {
    return "File too large. Maximum size is 10MB.";
  }

  return null;
}

function isStagedUploadUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && STAGED_UPLOAD_HOSTS.includes(parsed.hostname);
  } catch {
    return false;
  }
}

async function createStagedTarget(admin, uniqueFileName, fileType, fileSize) {
  console.log(`Requesting staged upload for ${uniqueFileName}...`);

  const stagedUploadResponse = await admin.graphql(
    `#graphql
    mutation stagedUploadsCreate($input: [StagedUploadInput!]!) {
      stagedUploadsCreate(input: $input) {
        stagedTargets {
          url
          resourceUrl
          parameters {
            name
            value
          }
        }
        userErrors {
          field
          message
        }
      }
    }`,
    {
      variables: {
        input: [
          {
            filename: uniqueFileName,
            mimeType: fileType,
            httpMethod: "POST",
            resource: "FILE",
            fileSize: fileSize.toString(),
          },
        ],
      },
    }
  );

  const stagedResult = await stagedUploadResponse.json();

  if (stagedResult.data?.stagedUploadsCreate?.userErrors?.length > 0) {
    const errors = stagedResult.data.stagedUploadsCreate.userErrors;
    console.error("Staged upload errors:", errors);
    return { error: { error: "Failed to create upload URL", details: errors[0].message } };
  }

  const target = stagedResult.data?.stagedUploadsCreate?.stagedTargets?.[0];
  if (!target) {
    return { error: { error: "Failed to get upload target" } };
  }

  return { target };
}

async function createFileAndGetUrl(admin, resourceUrl) {
  console.log(`Creating file in Shopify Files...`);

  const timestamp = Date.now();

  const fileCreateResponse = await admin.graphql(
    `#graphql
    mutation fileCreate($files: [FileCreateInput!]!) {
      fileCreate(files: $files) {
        files {
          id
          alt
          createdAt
          ... on MediaImage {
            id
            image {
              url
              originalSrc
            }
          }
          ... on GenericFile {
            id
            url
          }
        }
        userErrors {
          field
          message
        }
      }
    }`,
    {
      variables: {
        files: [
          {
            alt: `Customer attachment for custom cushion - ${timestamp}`,
            contentType: "IMAGE",
            originalSource: resourceUrl,
          },
        ],
      },
    }
  );

  const fileResult = await fileCreateResponse.json();

  if (fileResult.data?.fileCreate?.userErrors?.length > 0) {
    const errors = fileResult.data.fileCreate.userErrors;
    console.error("File create errors:", errors);
    return { error: { error: "Failed to create file in Shopify", details: errors[0].message } };
  }

  const createdFile = fileResult.data?.fileCreate?.files?.[0];

  // Get the URL from the file
  let fileUrl = createdFile?.image?.url || createdFile?.image?.originalSrc || createdFile?.url || null;

  // If no URL yet, poll for it (file processing may take a moment)
  if (!fileUrl && createdFile?.id) {
    console.log("File created but URL not ready, polling...");

    for (let i = 0; i < 10; i++) {
      await new Promise(resolve => setTimeout(resolve, 1000));

      const pollResponse = await admin.graphql(
        `#graphql
        query getFile($id: ID!) {
          node(id: $id) {
            ... on MediaImage {
              id
              image {
                url
                originalSrc
              }
            }
            ... on GenericFile {
              id
              url
            }
          }
        }`,
        {
          variables: { id: createdFile.id }
        }
      );

      const pollResult = await pollResponse.json();
      const node = pollResult.data?.node;

      fileUrl = node?.image?.url || node?.image?.originalSrc || node?.url || null;
      if (fileUrl) break;
    }
  }

  if (!fileUrl) {
    // Return the resourceUrl as fallback - it should work
    fileUrl = resourceUrl;
  }

  console.log(`File uploaded successfully: ${fileUrl}`);

  return { fileId: createdFile?.id, fileUrl };
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...getCorsHeaders(), "Content-Type": "application/json" },
  });
}

function getCorsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
}
