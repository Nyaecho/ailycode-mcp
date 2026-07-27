'use strict';

const config = require('./../config');

function extractIdentity(req, parsedUrl) {
  const headerName = config.auth.userHeader;
  let userId = headerName ? req.headers[headerName] : null;

  if (!userId && config.auth.userQueryParam && parsedUrl) {
    userId = parsedUrl.searchParams.get(config.auth.userQueryParam);
  }
  if (Array.isArray(userId)) userId = userId[0];

  const emailHeader = config.auth.emailHeader;
  let email = emailHeader ? req.headers[emailHeader] : null;
  if (Array.isArray(email)) email = email[0];

  return {
    userId: userId ? String(userId) : null,
    email: email ? String(email) : null,
  };
}

module.exports = { extractIdentity };
