/**
 * Priority-based multi-provider AI router for Xenon.
 * - high:   Gemini -> Groq -> Workers AI (structured classification, governance, task planning)
 * - medium: Groq -> Gemini -> Workers AI (interactive Oracle chat & tool calling)
 * - low:    Workers AI -> Groq -> Gemini (lightweight/short queries & summaries)
 */

export async function callGroq(env, { systemPrompt, dialogueTurns, readTools, runReadTool, maxTokens = 512 }) {
  const groqKey = env?.GROQ_API_KEY ? env.GROQ_API_KEY.trim() : '';
  if (!groqKey) return { text: null, diagnostic: 'GROQ_API_KEY not configured' };

  const llmMessages = [
    { role: 'system', content: systemPrompt },
    ...dialogueTurns.map(t => ({ role: t.sender_role === 'model' ? 'assistant' : 'user', content: t.content }))
  ];

  const modelsToTry = env.GROQ_MODEL
    ? env.GROQ_MODEL.split(',').map(m => m.trim()).filter(Boolean)
    : ['qwen/qwen3.8-27b', 'llama-3.3-70b-versatile', 'llama-3.1-8b-instant'];

  let lastDiag = null;
  for (const modelName of modelsToTry) {
    try {
      const payload = {
        model: modelName,
        messages: llmMessages,
        max_tokens: maxTokens,
        temperature: 0.3
      };
      if (readTools && readTools.length > 0) {
        payload.tools = readTools;
        payload.tool_choice = 'auto';
      }

      const groqRes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${groqKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload)
      });

      const groqData = await groqRes.json();
      const msgObj = groqData.choices?.[0]?.message;

      if (groqRes.ok && msgObj?.tool_calls?.length > 0 && typeof runReadTool === 'function') {
        const followUpMsgs = [...llmMessages, msgObj];
        for (const tc of msgObj.tool_calls.slice(0, 3)) {
          let parsedArgs = {};
          try { parsedArgs = JSON.parse(tc.function?.arguments || '{}'); } catch (_) {}
          const toolResult = await runReadTool(tc.function?.name, parsedArgs);
          followUpMsgs.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: toolResult
          });
        }
        const followRes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${groqKey}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            model: modelName,
            messages: followUpMsgs,
            max_tokens: maxTokens,
            temperature: 0.3
          })
        });
        const followData = await followRes.json();
        if (followRes.ok && followData.choices?.[0]?.message?.content) {
          return { text: followData.choices[0].message.content, provider: `groq:${modelName}`, diagnostic: null };
        }
      } else if (groqRes.ok && msgObj?.content) {
        return { text: msgObj.content, provider: `groq:${modelName}`, diagnostic: null };
      } else if (groqData.error) {
        lastDiag = `Groq (${modelName}) Error ${groqRes.status}: ${groqData.error.message || 'unknown'}`;
      } else {
        lastDiag = `Groq HTTP ${groqRes.status}`;
      }
    } catch (e) {
      lastDiag = `Groq fetch error: ${e.message}`;
    }
  }
  return { text: null, diagnostic: lastDiag };
}

export async function callGemini(env, { systemPrompt, dialogueTurns, maxTokens = 512 }) {
  const geminiKey = (env?.GEMINI_API_KEY || env?.GEMINI_KEY_API || '').trim();
  if (!geminiKey) return { text: null, diagnostic: 'GEMINI_KEY_API not configured' };

  try {
    const geminiModel = (env.GEMINI_MODEL || 'gemini-2.5-flash').trim();
    const geminiContents = dialogueTurns.map(t => ({
      role: t.sender_role === 'model' ? 'model' : 'user',
      parts: [{ text: t.content }]
    }));
    const gemRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(geminiModel)}:generateContent?key=${encodeURIComponent(geminiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: geminiContents,
          generationConfig: { maxOutputTokens: maxTokens, temperature: 0.2 }
        })
      }
    );
    const gemData = await gemRes.json();
    const gemText = gemData?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('').trim();
    if (gemRes.ok && gemText) {
      return { text: gemText, provider: `gemini:${geminiModel}`, diagnostic: null };
    }
    return {
      text: null,
      diagnostic: gemData?.error ? `Gemini Error ${gemRes.status}: ${gemData.error.message || 'unknown'}` : `Gemini HTTP ${gemRes.status}`
    };
  } catch (e) {
    return { text: null, diagnostic: `Gemini fetch error: ${e.message}` };
  }
}

export async function callWorkersAi(env, { systemPrompt, dialogueTurns, maxTokens = 512 }) {
  if (!env?.AI) return { text: null, diagnostic: 'Workers AI binding not available' };
  try {
    const cfMessages = [
      { role: 'system', content: systemPrompt },
      ...dialogueTurns.map(t => ({ role: t.sender_role === 'model' ? 'assistant' : 'user', content: t.content }))
    ];
    const cfRes = await env.AI.run('@cf/meta/llama-3.1-8b-instruct', {
      messages: cfMessages,
      max_tokens: maxTokens,
      temperature: 0.3
    });
    if (cfRes?.response && String(cfRes.response).trim()) {
      return { text: String(cfRes.response).trim(), provider: 'workers-ai:llama-3.1-8b', diagnostic: null };
    }
    return { text: null, diagnostic: 'Workers AI returned empty response' };
  } catch (e) {
    return { text: null, diagnostic: `Workers AI error: ${e.message}` };
  }
}

const PRIORITY_CHAINS = {
  high: ['gemini', 'groq', 'workers_ai'],
  medium: ['groq', 'gemini', 'workers_ai'],
  low: ['workers_ai', 'groq', 'gemini']
};

export async function runAiByPriority(env, priority, options) {
  const order = PRIORITY_CHAINS[priority] || PRIORITY_CHAINS.medium;
  const diagnostics = [];

  for (const providerKey of order) {
    let res;
    if (providerKey === 'gemini') res = await callGemini(env, options);
    else if (providerKey === 'groq') res = await callGroq(env, options);
    else res = await callWorkersAi(env, options);

    if (res?.text) {
      return { text: res.text, provider: res.provider, priority, diagnostics };
    }
    if (res?.diagnostic) diagnostics.push(res.diagnostic);
  }

  return { text: null, provider: 'deterministic-fallback', priority, diagnostics };
}
