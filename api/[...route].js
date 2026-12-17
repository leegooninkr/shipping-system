/**
 * Vercel Serverless Function 진입점 (/api/*)
 */
const { handleApiRequest } = require('../lib/router');

module.exports = async (req, res) => {
  return handleApiRequest(req, res);
};
