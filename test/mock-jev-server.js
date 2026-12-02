/**
 * Local TypeSafe AI (Jev) Mock Server
 * Simulates TypeSafe AI System One decision API for local development and offline testing.
 * Runs on http://localhost:3000
 */
import http from 'http';

const PORT = Number(process.env.PORT) || 3000;

// Test introspection: how many decision / chat requests & posts were received
const requestStats = { systemoneRequests: 0, chatRequests: 0, postsReceived: 0, lastBody: null };
const seenFaultOnce = new Set();

const VIOLATION_KEYWORDS = [
  'cờ bạc', 'cá độ', 'tài xỉu', 'bóng đá', 'game bài', 'nổ hũ',
  'vay tiền', 'vay nặng lãi', 'tín chấp', 'lãi suất',
  'spoiler', 'cốt truyện', 'kết phim', 'lộ nội dung',
  'tiền ảo', 'crypto', 'coin', 'làm giàu nhanh', 'đa cấp',
  'bóc phốt', 'drama', 'giật gân', 'showbiz',
  'cho thuê', 'thuê nhà', 'căn hộ', 'văn phòng', 'bán nhà', 'bất động sản', 'đất nền'
];

const server = http.createServer((req, res) => {
  // CORS Headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url, `http://localhost:${PORT}`);

  // Endpoint 1: GET /v1/models (Key validation probe)
  if (req.method === 'GET' && (url.pathname === '/v1/models' || url.pathname === '/models')) {
    const authHeader = req.headers['authorization'] || '';
    if (!authHeader.startsWith('Bearer ') || authHeader.length < 15) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'API key không hợp lệ hoặc bị từ chối' } }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      object: 'list',
      data: [
        { id: 'jev-latest', object: 'model', created: 1792021417, owned_by: 'typesafe-ai' },
        { id: 'jev-1.14.0', object: 'model', created: 1792021417, owned_by: 'typesafe-ai' },
        { id: 'jev-1.13.0', object: 'model', created: 1726700000, owned_by: 'typesafe-ai' }
      ]
    }));
    return;
  }

  // Test-only endpoint: GET /__stats
  if (req.method === 'GET' && url.pathname === '/__stats') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(requestStats));
    return;
  }

  // Endpoint 2: POST /v1/systemone (Jev System One decision API)
  if (req.method === 'POST' && (url.pathname === '/v1/systemone' || url.pathname === '/systemone')) {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const payload = JSON.parse(body);
        const questions = payload.questions || {};
        const answers = {};
        requestStats.systemoneRequests++;
        requestStats.postsReceived += Object.keys(questions).length;
        requestStats.lastBody = body;

        const TECH_KEYWORDS = ['it', 'ai', 'lập trình', 'developer', 'react', 'python', 'javascript', 'công nghệ', 'software', 'kỹ sư'];
        const RECRUIT_KEYWORDS = ['tuyển dụng', 'tuyển nhân viên', 'tìm việc', 'hiring', 'tuyển'];

        for (const [id, q] of Object.entries(questions)) {
          // Resolve postId if question uses atomic key (e.g. post_1__violate)
          const postId = id.includes('__') ? id.split('__')[0] : id;
          const stateContent = payload.state?.posts?.[postId]?.content || payload.state?.posts?.[id]?.content || '';
          const raw = (q.instructions || '');
          const contentMatch = raw.match(/Content:\s*["']?(.*?)["']?$/i) || raw.match(/Nội dung:\s*["']?(.*?)["']?$/i);
          const postText = (stateContent || (contentMatch ? contentMatch[1] : raw)).toLowerCase();
          // Test hook: simulate the API silently omitting an answer
          if (postText.includes('__no_answer__')) continue;

          let prob = 0.05;
          if (id.endsWith('__whitelist')) {
            const isMatch = TECH_KEYWORDS.some(kw => postText.includes(kw));
            prob = isMatch ? 0.96 : 0.04;
          } else {
            const allViolations = VIOLATION_KEYWORDS.concat(RECRUIT_KEYWORDS);
            const isViolation = allViolations.some(kw => postText.includes(kw));
            prob = isViolation ? 0.94 : 0.05;
          }

          answers[id] = {
            type: 'noul',
            noul: prob
          };
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          model: payload.model || 'jev-latest',
          answers: answers,
          usage: {
            inputTokens: 120,
            outputTokens: Object.keys(questions).length
          }
        }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid JSON payload' } }));
      }
    });
    return;
  }

  // Endpoint 3: POST /v1/chat/completions (OpenRouter LLM no-thinking mock)
  if (req.method === 'POST' && (url.pathname === '/v1/chat/completions' || url.pathname === '/chat/completions')) {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const payload = JSON.parse(body);
        requestStats.chatRequests++;
        requestStats.lastBody = body;

        const userMsg = (payload.messages || []).find(m => m.role === 'user')?.content || '';
        // Ping probe
        if (userMsg.trim() === 'Reply OK.') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            model: payload.model,
            choices: [{ message: { role: 'assistant', content: 'OK' } }],
            usage: { prompt_tokens: 12, completion_tokens: 2, total_tokens: 14, cost: 0.000003 }
          }));
          return;
        }

        const parsedUser = JSON.parse(userMsg);
        const schemaName = payload.response_format?.json_schema?.name || '';

        // Criteria compiler mock (compiled_filter_policy)
        if (schemaName === 'compiled_filter_policy') {
          const rawCrit = String(parsedUser.rawCriteria || '').replace(/\bcryto\b/gi, 'crypto');
          const rawWl = String(parsedUser.rawWhitelist || '');
          const hideTopics = rawCrit.split(/[,;\n]+/).map(s => s.trim()).filter(Boolean).map(t =>
            /ngoài/i.test(t) ? t.split(/\s+ngoài\s+/i)[0].trim() : t
          );
          const keepExceptions = [];
          rawCrit.split(/[,;\n]+/).forEach(seg => {
            const m = seg.trim().match(/^(.+?)\s+ngoài(?:\s+ngành)?\s+(.+)$/i);
            if (m) keepExceptions.push(`${m[1].trim()} ngành ${m[2].trim()}`);
          });
          if (rawWl.trim()) rawWl.split(/[,;\n]+/).map(s => s.trim()).filter(Boolean).forEach(w => keepExceptions.push(w));
          const compiled = {
            hideTopics: hideTopics.length ? hideTopics : ['Quảng cáo bán hàng'],
            keepExceptions,
            rubricTrue: 'Nội dung chính quảng bá hoặc thuộc danh sách hideTopics.',
            rubricFalse: 'Tin tức trung lập, thảo luận cá nhân, hoặc thuộc keepExceptions.'
          };
          const content = JSON.stringify(compiled);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            model: payload.model || 'openai/gpt-6-luna',
            choices: [{ message: { role: 'assistant', content } }],
            usage: { prompt_tokens: 210, completion_tokens: 95, total_tokens: 305, cost: 0.0000685 }
          }));
          return;
        }

        const posts = Array.isArray(parsedUser.posts) ? parsedUser.posts : [];
        const hasWhitelist = Boolean(parsedUser.whitelist);
        requestStats.postsReceived += posts.length;

        const isJudgeSchema = schemaName === 'benchmark_judge_verdicts';
        // Test hooks for GPT-6 Luna benchmark reliability tests (only affect candidate LLM calls, not Judge)
        if (!isJudgeSchema && payload.model === 'openai/gpt-6-luna') {
          const truncatePost = posts.find(p => String(p.content || '').includes('__fail_once_truncate__'));
          if (truncatePost && !seenFaultOnce.has(truncatePost.id)) {
            seenFaultOnce.add(truncatePost.id);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              model: payload.model,
              choices: [{ finish_reason: 'length', message: { role: 'assistant', content: '{"results":[{"id":"' + truncatePost.id + '","violate":0.1' } }],
              usage: { prompt_tokens: 300, completion_tokens: 384, total_tokens: 684, cost: 0.000222 }
            }));
            return;
          }
          if (posts.some(p => String(p.content || '').includes('__always_refuse__'))) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              model: payload.model,
              choices: [{ finish_reason: 'content_filter', message: { role: 'assistant', content: null, refusal: 'Content blocked by safety policy' } }],
              usage: { prompt_tokens: 250, completion_tokens: 18, total_tokens: 268, cost: 0.000034 }
            }));
            return;
          }
        }

        const TECH_KEYWORDS = ['it', 'ai', 'lập trình', 'developer', 'react', 'python', 'javascript', 'công nghệ', 'software', 'kỹ sư'];
        const RECRUIT_KEYWORDS = ['tuyển dụng', 'tuyển nhân viên', 'tìm việc', 'hiring', 'tuyển'];
        const allViolations = VIOLATION_KEYWORDS.concat(RECRUIT_KEYWORDS);

        const results = [];
        for (const p of posts) {
          const text = String(p.content || '').toLowerCase();
          if (text.includes('__no_answer__')) continue;
          const isViolation = allViolations.some(kw => text.includes(kw));
          if (isJudgeSchema) {
            const isWl = hasWhitelist && TECH_KEYWORDS.some(kw => text.includes(kw));
            const shouldHide = isViolation && !isWl;
            results.push({
              id: p.id,
              shouldHide,
              confidence: shouldHide ? 0.96 : 0.94,
              reason: shouldHide ? 'Matches filter criteria' : 'Outside filter criteria'
            });
          } else {
            const entry = { id: p.id, violate: isViolation ? 0.93 : 0.04 };
            if (hasWhitelist) {
              const isWl = TECH_KEYWORDS.some(kw => text.includes(kw));
              entry.whitelist = isWl ? 0.95 : 0.05;
            }
            results.push(entry);
          }
        }

        const content = JSON.stringify({ results });
        const promptTokens = Math.max(80, Math.ceil(body.length / 4));
        const completionTokens = Math.max(20, Math.ceil(content.length / 3));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          model: payload.model || 'google/gemini-3.5-flash-lite',
          choices: [{ message: { role: 'assistant', content } }],
          usage: {
            prompt_tokens: promptTokens,
            completion_tokens: completionTokens,
            total_tokens: promptTokens + completionTokens,
            cost: Number(((promptTokens * 0.3 + completionTokens * 2.5) / 1_000_000).toFixed(8))
          }
        }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid JSON payload' } }));
      }
    });
    return;
  }

  // Not Found
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: { message: `Endpoint ${url.pathname} not found on Mock Server` } }));
});

server.listen(PORT, () => {
  console.log(`\n🚀 [Jev Mock Server] Đang chạy tại: http://localhost:${PORT}`);
  console.log(`👉 Endpoint Models:    GET  http://localhost:${PORT}/v1/models`);
  console.log(`👉 Endpoint SystemOne: POST http://localhost:${PORT}/v1/systemone`);
  console.log(`💡 Mẹo: Trong popup extension, mở "Tùy chỉnh Endpoint" và điền: http://localhost:${PORT}\n`);
});
