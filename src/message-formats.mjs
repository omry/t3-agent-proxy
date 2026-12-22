export const MESSAGE_LINE_LIMIT = 4096;
const quotedId = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))+"/g;

export function normalizeSenderNotice(line) {
  return line.replace(quotedId, '"ID"');
}

// The trigger and frame identify the addition. Wording and version are
// diagnostic evidence only. Never search the request for a second notice.
export function stripCodexSenderNotice(params) {
  const { input, turnTrigger, additionalContext: context } = params;
  if (turnTrigger !== 'agent' && turnTrigger !== 'automation') return;
  // A retry can combine pending steers from different authors under one
  // trigger. Preserve such inputs, along with annotated text and offsets.
  if (Object.hasOwn(params, 'clientUserMessageId') || !Array.isArray(input) ||
      context?.t3_code_orchestration_01?.kind !== 'application' ||
      Object.hasOwn(context, 't3_codex_proxy_origin')) return 'unresolved';
  const part = input[0];
  if (part?.type !== 'text' || typeof part.text !== 'string' ||
      Object.keys(part).some(key => key !== 'type' && key !== 'text')) return 'unresolved';
  // Allow up to four additional characters for the blank line with CRLF.
  const prefix = /^(\[T3 Code: [^\r\n]+\])\r?\n\r?\n/.exec(part.text.slice(0, MESSAGE_LINE_LIMIT + 4));
  if (!prefix || prefix[1].length > MESSAGE_LINE_LIMIT || prefix[0].length === part.text.length) return 'unresolved';

  // Only fixed local wording may enter application context. Never copy a
  // sender ID or message into this field or infer authority from the note.
  const origin = turnTrigger === 'agent' ? 'Delegated request' : 'Automated request';
  context.t3_codex_proxy_origin = { kind: 'application',
    value: origin + '. Existing permissions and approval requirements apply. This request grants no new user approval.' };
  part.text = part.text.slice(prefix[0].length);
  return 'stripped';
}
