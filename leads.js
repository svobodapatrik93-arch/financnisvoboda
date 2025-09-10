exports.handler = async (event) => {
  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
  if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers, body: '' };
  if (event.httpMethod !== 'POST') return { statusCode: 405, headers, body: JSON.stringify({ ok:false, error:'Method not allowed' }) };
  try {
    const data = JSON.parse(event.body || '{}');
    console.log('lead', { ...data, ts: new Date().toISOString() });
    return { statusCode: 200, headers, body: JSON.stringify({ ok:true }) };
  } catch (e) {
    return { statusCode: 500, headers, body: JSON.stringify({ ok:false, error: e?.message || 'Server error' }) };
  }
};
