/**
 * Wedbook - Netlify Function: delete
 * ---------------------------------------------------------------
 * Deletes a file from ImageKit server-side, using the PRIVATE key.
 *
 * REQUEST : POST /.netlify/functions/delete  (application/json)
 * BODY    : { "fileId": "<imagekit_file_id>" }
 * SUCCESS : { "success": true }
 * ERROR   : { "success": false, "error": "<reason>" }
 *
 * The private key is read ONLY from process.env.IMAGEKIT_PRIVATE_KEY.
 */

const https = require('https');

exports.handler = async function (event) {
  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type': 'application/json'
  };

  // CORS preflight
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers, body: '' };
  }

  if (event.httpMethod !== 'POST') {
    return {
      statusCode: 405,
      headers,
      body: JSON.stringify({ success: false, error: 'Method not allowed. Use POST.' })
    };
  }

  const privateKey = process.env.IMAGEKIT_PRIVATE_KEY;
  if (!privateKey) {
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ success: false, error: 'IMAGEKIT_PRIVATE_KEY is not configured on the server.' })
    };
  }

  // 1) Parse JSON body -> fileId
  let fileId;
  try {
    const body = JSON.parse(event.body || '{}');
    fileId = typeof body.fileId === 'string' ? body.fileId.trim() : '';
  } catch (parseError) {
    return {
      statusCode: 400,
      headers,
      body: JSON.stringify({ success: false, error: 'Invalid JSON body.' })
    };
  }

  if (!fileId) {
    return {
      statusCode: 400,
      headers,
      body: JSON.stringify({ success: false, error: 'fileId is required.' })
    };
  }

  // 2) HTTP DELETE https://api.imagekit.io/v1/files/{fileId}
  try {
    const result = await deleteFromImageKit(fileId, privateKey);

    // 3) HTTP 204 = success; anything else = error
    if (result.status === 204) {
      return { statusCode: 200, headers, body: JSON.stringify({ success: true }) };
    }

    let reason = 'ImageKit delete failed (HTTP ' + result.status + ').';
    if (result.body) {
      try {
        const parsed = JSON.parse(result.body);
        if (parsed.message) { reason = parsed.message; }
      } catch (ignore) { /* non-JSON error body - keep default reason */ }
    }
    return { statusCode: 200, headers, body: JSON.stringify({ success: false, error: reason }) };
  } catch (requestError) {
    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({ success: false, error: requestError.message || 'Delete request failed.' })
    };
  }
};

/* Low-level ImageKit DELETE using the built-in https module
   (works on every Node version Netlify supports). */
function deleteFromImageKit(fileId, privateKey) {
  return new Promise(function (resolve, reject) {
    const basicAuth = Buffer.from(privateKey + ':').toString('base64');

    const options = {
      hostname: 'api.imagekit.io',
      path: '/v1/files/' + encodeURIComponent(fileId),
      method: 'DELETE',
      headers: {
        'Authorization': 'Basic ' + basicAuth
      }
    };

    const req = https.request(options, function (res) {
      let raw = '';
      res.on('data', function (chunk) { raw += chunk; });
      res.on('end', function () { resolve({ status: res.statusCode, body: raw }); });
    });

    req.on('error', function (err) { reject(err); });
    req.end();
  });
}
