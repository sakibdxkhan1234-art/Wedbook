/**
 * Wedbook - Netlify Function: auth
 * ---------------------------------------------------------------
 * Generates the ImageKit authentication signature required for
 * DIRECT browser -> ImageKit uploads.
 *
 * REQUEST : GET /.netlify/functions/auth
 * RESPONSE: { "token": "<uuid>", "expire": <unixSeconds>, "signature": "<hmac>" }
 *
 * The ImageKit PRIVATE key is read ONLY from the Netlify environment
 * variable IMAGEKIT_PRIVATE_KEY - it is never sent to the client.
 */

const crypto = require('crypto');

exports.handler = async function (event) {
  // CORS: allow calls from any Wedbook deployment / preview URL
  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store'
  };

  // Handle CORS preflight
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers, body: '' };
  }

  if (event.httpMethod !== 'GET') {
    return {
      statusCode: 405,
      headers,
      body: JSON.stringify({ error: 'Method not allowed. Use GET.' })
    };
  }

  const privateKey = process.env.IMAGEKIT_PRIVATE_KEY;
  if (!privateKey) {
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ error: 'IMAGEKIT_PRIVATE_KEY is not configured on the server.' })
    };
  }

  // 1) Random token
  const token = crypto.randomUUID();

  // 2) Expiry - 30 minutes from now (unix seconds)
  const expire = Math.floor(Date.now() / 1000) + 1800;

  // 3) HMAC-SHA1(token + expire, privateKey) as hex
  const signature = crypto
    .createHmac('sha1', privateKey)
    .update(token + expire)
    .digest('hex');

  return {
    statusCode: 200,
    headers,
    body: JSON.stringify({ token: token, expire: expire, signature: signature })
  };
};
