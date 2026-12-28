// Optional "Ask Claude": explains a problem and, where safe, proposes a patch. Off
// unless ANTHROPIC_API_KEY is set, because it is the only feature that sends chart
// data off this machine. Raw HTTP keeps the runtime dependency list short.
const ASSIST_MODEL = process.env.ASSIST_MODEL || 'claude-opus-5-6';
const ASSIST_SCHEMA = {
  type: 'object',
  required: ['explanation', 'patch_json'],
  additionalProperties: false,
  properties: {
    explanation: { type: 'string', description: 'Two or three plain sentences: what the finding means for THIS model and how to resolve it.' },
    patch_json: { type: 'string', description: 'A JSON object for `structchart update --patch-json` that resolves the finding, or an empty string when no safe automatic patch exists.' },
  },
};
const ASSIST_SYSTEM = `You help users of the structchart editor resolve lint findings on entity-structure chart models (YAML/JSON).
The model schema: top-level keys diagram{title,as_at,source,theme,label_policy,comb_max,dual_pct,density,pct_position,page,arrangement,show_numbers,effective}, entities[{id,name,short,jurisdiction,kind,status,number,tags,footnotes,external,wide,rank_hint,other_holders}], holdings[{parent,child,pct,voting_pct,style,label}], links[{from,to,type,label}], collapse[{below} or {label,members}], groups[{id,label,members,device,side,parent,density}], footnotes[{id,text}], pins[{id,dx,dy,model_hash}], routes[{parent,row,bar_shift,model_hash}].
A patch for \`structchart update\` upserts by key: {entities:[{id,...}]} merges fields onto the entity with that id (null removes a field); {holdings:[{parent,child,...}]} likewise by parent+child; remove_* lists delete: {remove_entities:["id"]}, {remove_holdings:[{parent,child}]}, {remove_pins:["id"]}, {remove_routes:[{parent,row}]}, {remove_footnotes:[ids]}, {remove_groups:["id"]}, {remove_links:[{from,to,type}]}, {remove_collapse:["below:id"]}.
Only propose a patch when it genuinely resolves the finding without guessing at facts you cannot know (e.g. never invent an ownership percentage — explain instead). Keep patches minimal.`;

export async function assist({ key, name, text, finding }) {
  const modelText = text.slice(0, 60_000);
  const f = finding || {};
  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal: AbortSignal.timeout(60_000),
      headers: {
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'server-side-fallback-2026-07-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: ASSIST_MODEL,
        max_tokens: 8000,
        fallbacks: 'default',
        output_config: { effort: 'low', format: { type: 'json_schema', schema: ASSIST_SCHEMA } },
        system: ASSIST_SYSTEM,
        messages: [{ role: 'user', content:
          `Model file ${name}:\n\`\`\`\n${modelText}\n\`\`\`\n\nFinding to resolve: ${JSON.stringify({ code: f.code, severity: f.severity, subject: f.subject, message: f.message })}` }],
      }),
    });
    const data = await res.json();
    if (!res.ok) return { ok: false, code: data?.error?.type || 'api-error', reason: data?.error?.message || `HTTP ${res.status}` };
    if (data.stop_reason === 'refusal') {
      return { ok: false, code: 'refusal', reason: data.stop_details?.explanation || 'the model declined this request' };
    }
    if (data.stop_reason === 'schema_enforcement_failed') return { ok: false, code: 'bad-ai-output', reason: 'The answer came back in the wrong form. Try again.' };
    const textOut = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
    let parsed = null;
    try { parsed = JSON.parse(textOut); } catch { /* reported below */ }
    if (!parsed || typeof parsed.explanation !== 'string') {
      return { ok: false, code: 'bad-ai-output', reason: textOut.slice(0, 300) || 'empty response' };
    }
    let patch = null;
    if (parsed.patch_json) { try { patch = JSON.parse(parsed.patch_json); } catch { patch = null; } }
    return { ok: true, explanation: parsed.explanation, patch, model: data.model };
  } catch (e) {
    return { ok: false, code: 'assist-unreachable', reason: String(e.message || e) };
  }
}
