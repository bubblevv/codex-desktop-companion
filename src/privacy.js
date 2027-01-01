'use strict';

// Shared with isolated Python recovery; invalid rules stop exports.
const policy = require('../skills/resume-text-only/scripts/privacy_rules.json');
if (policy.version !== 1 || !Array.isArray(policy.rules) || !policy.rules.length ||
    typeof policy.sensitive_key !== 'string' || !policy.sensitive_key.trim()) throw Error('脱敏规则不可用');
const rules = policy.rules.map(({pattern, replacement}) => {
  if (typeof pattern !== 'string' || !pattern.trim() || typeof replacement !== 'string') throw Error('脱敏规则无效');
  return {pattern:new RegExp(pattern, 'gi'), replacement};
});
if (!Array.isArray(policy.gateway_rules) || !policy.gateway_rules.length ||
    typeof policy.gateway_key !== 'string' || !policy.gateway_key.trim()) throw Error('网关脱敏规则不可用');
const gatewayRules = policy.gateway_rules.map(({pattern, replacement}) => {
  if (typeof pattern !== 'string' || !pattern.trim() || typeof replacement !== 'string') throw Error('网关脱敏规则无效');
  return {pattern:new RegExp(pattern, 'gi'), replacement};
});
const sensitiveKey = new RegExp('^(?:'+policy.sensitive_key+')$', 'i');
const assignment = new RegExp('(?:^|[^A-Za-z0-9_])(?:'+policy.sensitive_key+')["\']?[ \\t]*(?:[:：=]|是|为)[ \\t]*','gi');

function valueEnd(text, start, keyStart) {
  const quote = text[start];
  if (keyStart != null && /^(?:[|>][0-9+-]*[ \t]*)?(?:\r?\n|$)/.test(text.slice(start))) {
    // YAML literal, folded and nested values belong to the sensitive key.
    const lineStart=text.lastIndexOf('\n',start-1)+1;
    const indent=/^[ \t]*/.exec(text.slice(lineStart))[0].length;
    let end=text.indexOf('\n',start);
    if(end<0)return text.length;
    end++;
    while(end<text.length) {
      let next=text.indexOf('\n',end);
      if(next<0)next=text.length;
      const line=text.slice(end,next);
      if(line.trim() && /^[ \t]*/.exec(line)[0].length<=indent)return end;
      end=next<text.length?next+1:next;
    }
    return end;
  }
  if ('"\'\x60'.includes(quote || '\0')) {
    for (let i=start+1;i<text.length;i++) {
      if (text[i]==='\\') {i++;continue;}
      if (text[i]===quote) {
        if (text[i+1]===quote) {i++;continue;}
        return i+1;
      }
    }
    return text.length;
  }
  if (quote==='{' && keyStart!=null && !/^\{\s*(?:["'}]|$)/.test(text.slice(start))) {
    // ODBC brace quoting allows doubled closing braces; omit the whole line.
    const end=text.indexOf('\n',start);
    return end<0?text.length:end;
  }
  if (quote==='{' || quote==='[') {
    const stack=[quote==='{'?'}':']'];
    for(let i=start+1;i<text.length;i++) {
      if ('"\'\x60'.includes(text[i])) {i=valueEnd(text,i)-1;continue;}
      if (text[i]==='{' || text[i]==='[') stack.push(text[i]==='{'?'}':']');
      else if(text[i]===stack[stack.length-1]) {stack.pop();if(!stack.length)return i+1;}
    }
    return text.length;
  }
  let end=start;
  while(end<text.length && !/[\r\n]/.test(text[end]))end++;
  return end;
}

function sensitiveRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entries=Object.entries(value);
  return entries.some(([key])=>/^value$/i.test(key)) && entries.some(([key,item])=>
    /^(?:name|key)$/i.test(key) && typeof item==='string' && sensitiveKey.test(item));
}

function recordValue(value) {
  if (sensitiveRecord(value)) return {value:'[redacted]',changed:true};
  if (!value || typeof value !== 'object') return {value,changed:false};
  let changed=false;
  const map=item=>{const result=recordValue(item);changed=changed||result.changed;return result.value;};
  const output=Array.isArray(value)?value.map(map):
    Object.fromEntries(Object.entries(value).map(([key,item])=>[key,map(item)]));
  return {value:output,changed};
}

const recordSelector=new RegExp('["\'](?:name|key)["\']\\s*:\\s*["\'](?:'+policy.sensitive_key+')["\']','i');
function redactRecords(text) {
  let output='',cursor=0;
  for(let start=text.indexOf('{');start>=0;start=text.indexOf('{',cursor)) {
    const end=valueEnd(text,start);
    const chunk=text.slice(start,end);
    let replacement=chunk;
    try {
      const result=recordValue(JSON.parse(chunk));
      if(result.changed)replacement=JSON.stringify(result.value);
    } catch {
      // A truncated credential record is ambiguous; omit its entire source span.
      if(recordSelector.test(chunk) && /["']value["']\s*:/i.test(chunk))replacement='[redacted]';
    }
    output+=text.slice(cursor,start)+replacement;
    cursor=end;
  }
  return output+text.slice(cursor);
}

function plain(text) {
  text=redactRecords(text);
  for(const rule of rules) text=text.replace(rule.pattern,()=>rule.replacement);
  assignment.lastIndex=0;
  let match, cursor=0, output='';
  while((match=assignment.exec(text))) {
    const end=valueEnd(text,assignment.lastIndex,match.index);
    output+=text.slice(cursor,match.index)+'[redacted]';
    cursor=Math.max(end,assignment.lastIndex);
    assignment.lastIndex=cursor;
  }
  return output+text.slice(cursor);
}

function decoded(text) {
  for(let i=0;i<8;i++) {
    const before=text;
    text=text.replace(/(?:%[0-9a-f]{2})+/gi,part=>{
      try{return decodeURIComponent(part);}catch{return part.replace(/%([0-9a-f]{2})/gi,(_,hex)=>String.fromCharCode(parseInt(hex,16)));}
    });
    const next=text.replace(/\\u([0-9a-f]{4})|\\x([0-9a-f]{2})|\\([\\/"'rnt])|&(quot|apos|amp|#34|#39|#x22|#x27);/gi,
      (_,u,x,escaped,entity)=>u||x?String.fromCharCode(parseInt(u||x,16)):
        escaped?({'r':'\r','n':'\n','t':'\t'}[escaped]||escaped):
        ({quot:'"',apos:"'",amp:'&','#34':'"','#39':"'",'#x22':'"','#x27':"'"}[entity.toLowerCase()]));
    if(next===before)return text;
    text=next;
  }
  return text;
}

function redact(value) {
  const text=String(value ?? '');
  const view=decoded(text);
  if(view!==text && plain(view)!==view) {
    // Encoded quoting and line breaks can cross source lines; omit the message.
    return '[redacted]';
  }
  return plain(text);
}

function containsSensitive(value) {
  return typeof value === 'string' && redact(value) !== value;
}

function redactValue(value) {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map(redactValue);
  if (value && typeof value === 'object') {
    if (sensitiveRecord(value)) return '[redacted]';
    return Object.fromEntries(Object.entries(value).map(([key,item])=>[
      redact(key),sensitiveKey.test(decoded(key))?'[redacted]':redactValue(item)]));
  }
  return value;
}

const gatewayKey = new RegExp('^(?:'+policy.gateway_key+')$', 'i');
const gatewayAssignment = new RegExp('(?:^|[^A-Za-z0-9_])(?:'+policy.gateway_key+')["\']?[ \t]*(?:[:：=]|是|为)[ \t]*["\']?','gi');

// Outbound model requests use a narrower, high-confidence secret policy. Paths,
// addresses and project identifiers stay intact so Codex can still work safely.
function gatewayPlain(text) {
  text=redactRecords(text);
  for(const rule of gatewayRules) text=text.replace(rule.pattern,()=>rule.replacement);
  gatewayAssignment.lastIndex=0;
  let match, cursor=0, output='';
  while((match=gatewayAssignment.exec(text))) {
    const end=valueEnd(text,gatewayAssignment.lastIndex,match.index);
    output+=text.slice(cursor,match.index)+'[redacted]';
    cursor=Math.max(end,gatewayAssignment.lastIndex);
    gatewayAssignment.lastIndex=cursor;
  }
  return output+text.slice(cursor);
}

function redactGateway(value) {
  const text=String(value ?? '');
  const view=decoded(text);
  if(view!==text && gatewayPlain(view)!==view) return '[redacted]';
  return gatewayPlain(text);
}

function isGatewaySensitiveKey(key) {
  gatewayKey.lastIndex=0;
  return gatewayKey.test(decoded(String(key ?? '')));
}

function redactGatewayValue(value) {
  if (typeof value === 'string') return redactGateway(value);
  if (Array.isArray(value)) return value.map(redactGatewayValue);
  if (value && typeof value === 'object') {
    if (sensitiveRecord(value)) return '[redacted]';
    return Object.fromEntries(Object.entries(value).map(([key,item])=>[
      key,isGatewaySensitiveKey(key)?'[redacted]':redactGatewayValue(item)]));
  }
  return value;
}

module.exports = {redact, containsSensitive, redactValue,
  redactGateway, redactGatewayValue, isGatewaySensitiveKey};
