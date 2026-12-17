/**
 * 통합 HTTP API 라우터 (Vercel Serverless & 로컬/NAS Node.js 공용)
 */
const service = require('./sheetsService');

function sendJson(res, statusCode, payload) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.end(JSON.stringify(payload));
}

async function readRequestBody(req) {
  if (req.body !== undefined) {
    return req.body;
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const ct = String(req.headers['content-type'] || '').toLowerCase();
      if (ct.includes('application/json') && raw.trim()) {
        try {
          return resolve(JSON.parse(raw));
        } catch (e) {
          return resolve(raw);
        }
      }
      resolve(raw);
    });
    req.on('error', reject);
  });
}

async function handleApiRequest(req, res) {
  if (req.method === 'OPTIONS') {
    return sendJson(res, 200, { ok: true });
  }

  const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = parsedUrl.pathname.replace(/\/+$/, '');
  const query = parsedUrl.searchParams;

  try {
    // Health check & AS Webhook GET check
    if (pathname === '/api/health' || (pathname === '/api/webhook/as' && req.method === 'GET') || query.get('test') === 'webhook') {
      return sendJson(res, 200, {
        status: 'OK',
        message: '앤로보틱스 자재출하관리 초고속 미들웨어 API 정상 가동 중',
        timestamp: new Date().toISOString()
      });
    }

    if (pathname === '/api/initial' && req.method === 'GET') {
      const manager = query.get('manager') || '전체';
      const data = await service.apiGetInitialData(manager);
      return sendJson(res, 200, data);
    }

    if (pathname === '/api/shipments' && req.method === 'GET') {
      const manager = query.get('manager') || '전체';
      const force = query.get('force') === '1';
      const list = await service.apiGetManagerShipments(manager, force);
      return sendJson(res, 200, list);
    }

    if (req.method === 'POST') {
      const body = await readRequestBody(req);

      if (pathname === '/api/use') {
        const result = await service.apiProcessUse(body);
        return sendJson(res, 200, result);
      }
      if (pathname === '/api/return') {
        const result = await service.apiProcessReturn(body);
        return sendJson(res, 200, result);
      }
      if (pathname === '/api/batch-action') {
        const result = await service.apiProcessBatchAction(body);
        return sendJson(res, 200, result);
      }
      if (pathname === '/api/shipment-batch') {
        const result = await service.apiProcessNewShipmentBatch(body);
        return sendJson(res, 200, result);
      }
      if (pathname === '/api/webhook/as' || pathname === '/webhook/as') {
        const input = (body && typeof body === 'object' && typeof body.text === 'string' && Object.keys(body).length === 1)
          ? body.text
          : body;
        const result = await service.apiProcessAsWebhook(input);
        return sendJson(res, 200, result);
      }
    }

    return sendJson(res, 404, { success: false, message: `지원하지 않는 경로입니다: ${pathname}` });
  } catch (err) {
    console.error(`[API Error] ${pathname}:`, err);
    return sendJson(res, 500, { success: false, message: err.message || '서버 내부 오류가 발생했습니다.' });
  }
}

module.exports = { handleApiRequest };
