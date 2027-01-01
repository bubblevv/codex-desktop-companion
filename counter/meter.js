'use strict';

const {DatabaseSync} = require('node:sqlite');
const {idOK,eligible,readDb,key} = require('./sessions');
const {inputRounds} = require('./rounds');
const limits = Object.freeze({calls:95,rounds:80});

function editorId(uri) {
  if (uri?.scheme!=='openai-codex') return;
  const id=/^\/local\/([^/]+)\/?$/.exec(uri.path)?.[1];
  if (idOK(id)) return id.toLowerCase();
}

// Restrict the index lookup to the workspace, including Windows extended paths.
function projectThreads(home,roots) {
  if (!roots.size) return [];
  return readDb(home,db=>{
    // Preserve the stored casing for the (archived,cwd,updated_at_ms) index.
    const dirs=db.prepare('SELECT DISTINCT cwd FROM threads WHERE archived=0')
      .all().map(r=>r.cwd).filter(dir=>dir && roots.has(key(dir)));
    if (!dirs.length) return [];
    const sql="SELECT id,source,originator,archived,cwd,rollout_path,agent_path,attached_thread_parent_id,"+
      "coalesce(updated_at_ms,updated_at*1000) AS updated,"+
      "coalesce(nullif(name,''),CASE WHEN title<>first_user_message THEN title END) AS label "+
      "FROM threads WHERE archived=0 AND source='vscode' AND cwd IN ("+
      dirs.map(()=>'?').join(',')+") ORDER BY updated DESC,id DESC";
    return db.prepare(sql).all(...dirs).filter(row=>eligible(row,home,roots));
  });
}

function select(rows,editor,pinned,view={}) {
  const title=value=>String(value || '').replace(/\s+/g,' ').trim();
  if (pinned) return {row:rows.find(r=>r.id===pinned),mode:'手动选择'};
  if (view.sidebar || (!editor && view.title)) {
    const name=title(view.title);
    const matches=name && name!=='Codex' ? rows.filter(r=>title(r.label)===name) : [];
    if (matches.length===1) return {row:matches[0],mode:view.sidebar?'当前侧边栏':'当前 Codex 窗口'};
    return {mode:matches.length>1?'有同名会话，请点击选择':'未匹配到当前会话，请点击选择'};
  }
  if (editor) return {row:rows.find(r=>r.id===editor),mode:'当前标签页'};
  return {mode:'请打开 Codex 会话或点击选择'};
}

function capNotice(error) {
  if (typeof error!=='string' || error.length>16384) return;
  let message=error.replace(/^上游错误\s*\(400\)\s*[:：]\s*/,'').trim();
  if (message.startsWith('{')) {
    try { message=JSON.parse(message)?.error?.message; } catch { return; }
  }
  if (typeof message!=='string') return;
  message=message.replace(/^GPT[ \t]+/i,'');
  // Keep both the unit and the reported limit when reading older sessions.
  const match=/^(?:当前会话已达\s*(80|100)\s*轮上限|本会话累计调用已达\s*(95|100)\s*次上限)[，,]\s*(.*?)[。.]?\s*$/.exec(message);
  if (match) {
    const [,rounds,calls,notice]=match;
    const short=/^请新开会话继续(?:（前面已(?:合格记录|完成对话)不受影响）)?$/.test(notice);
    const full=rounds
      ? '请新开会话继续。上限按历史助手轮数计算，工具调用也可能增加轮数。本次请求不计分，已有记录仍按会话质量判定'
      : '跨日不清零，重发也可能计次。请新开会话继续，已有合格记录不受影响';
    if (short || notice===full) return {kind:rounds?'rounds':'calls',value:Number(rounds||calls)};
  }
  if (/^当前会话上下文已接近\s*250K\s*上限[，,]\s*请直接新开一个会话继续(?:（此前已完成的轮次会自动保留计入通过率）)?[。.]?\s*$/i.test(message)) return {kind:'context'};
}

function localDay(now) {
  const start=new Date(now);
  start.setHours(0,0,0,0);
  const end=new Date(start);
  end.setDate(end.getDate()+1);
  return [start.getTime()/1000,end.getTime()/1000];
}

function dollars(value) {
  if (value==null || String(value).trim()==='') return;
  const number=Number(value);
  if (Number.isFinite(number) && number>=0) return number;
}

// An interrupted stream can have a 2xx status without a completed response.
// Require explicit input and output zeros. Missing legacy fields are unknown.
function emptyUsage(row,price) {
  const zero=value=>value===0 || value==='0';
  return zero(row.input_tokens) && zero(row.output_tokens) &&
    zero(row.cache_read_tokens ?? 0) && zero(row.cache_creation_tokens ?? 0) &&
    (price===0 || row.total_cost_usd==null);
}

function sessionIndex(db) {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' "+
    "AND tbl_name='proxy_request_logs' AND name='idx_request_logs_session'").get()
    ? 'INDEXED BY idx_request_logs_session ' : '';
}

function readCounts(file,ids,now=Date.now(),{includeUsage=false}={}) {
  if (!ids.length) return [];
  const [from,until]=localDay(now);
  const db=new DatabaseSync(file,{readOnly:true,allowExtension:false});
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=50');
    // The proxy session ID survives provider changes. Imported session records
    // describe the same traffic and must never be added to this count.
    // Some CC Switch databases otherwise scan every Codex log by app_type.
    const index=sessionIndex(db);
    // Older CC Switch releases may have counts without timing or pricing data.
    const columns=new Set(db.prepare('PRAGMA table_info(proxy_request_logs)').all().map(c=>c.name));
    const metrics=['created_at','input_tokens','cache_read_tokens','input_token_semantics',
      'cache_creation_tokens','output_tokens','latency_ms','total_cost_usd']
      .filter(name=>columns.has(name)).map(name=>'l.'+name+', ').join('');
    const query=db.prepare("SELECT l.status_code AS status, "+metrics+
      "CASE WHEN l.status_code=400 THEN l.error_message END AS error "+
      "FROM proxy_request_logs l "+index+
      "WHERE l.session_id=? AND l.app_type='codex' AND l.data_source='proxy'");
    return ids.map(id=>{
      if (!idOK(id)) throw Error('会话编号无效');
      let successes=0, empty=0, attempts=0, cap, capAt=-Infinity, latest, cost=0, today=0;
      const usage=includeUsage?[]:undefined;
      let input=0, cached=0, output=0, complete=true, tied=false;
      for (const r of query.all('codex_'+id)) {
        attempts++;
        // Concurrent streams can finish after the first rejection. Only another
        // explicit limit can change the reported reason, never a late 2xx.
        if (r.status===400 && (r.created_at ?? 0)>=capAt) {
          const notice=capNotice(r.error);
          if (notice) {
            cap=notice;
            capAt=r.created_at ?? 0;
          }
        }
        if (r.status<200 || r.status>=300 || r.status==null) continue;
        successes++;
        const price=dollars(r.total_cost_usd);
        cost+=price ?? NaN;
        if (r.created_at>=from && r.created_at<until) today+=price ?? NaN;
        if (emptyUsage(r,price)) {
          empty++;
          continue;
        }
        if(usage && r.input_tokens>0 && r.output_tokens>0)
          usage.push([r.input_tokens,r.output_tokens,r.cache_read_tokens]);
        if (!latest || r.created_at>=latest.created_at) {
          tied=latest?.created_at===r.created_at;
          latest=r;
        }
        if (r.input_tokens==null || r.cache_read_tokens==null) complete=false;
        // Inclusive input already contains cached tokens. Older exclusive logs
        // record fresh input, cache reads and cache writes separately.
        input+=Number(r.input_tokens || 0);
        if (r.input_token_semantics===0) {
          input+=Number(r.cache_read_tokens || 0)+Number(r.cache_creation_tokens || 0);
        }
        cached+=Number(r.cache_read_tokens || 0);
        output+=Number(r.output_tokens || 0);
      }
      const speed=latest?.latency_ms>0 && latest.output_tokens!=null
        ? latest.output_tokens*1000/latest.latency_ms : undefined;
      // Same-second finishes have no reliable ordering across branches.
      const match=!tied && latest?.created_at && latest.input_tokens>0 && latest.output_tokens>0
        ? {at:latest.created_at,input:latest.input_tokens,output:latest.output_tokens,
           cached:latest.cache_read_tokens} : undefined;
      return {successes,empty,attempts,cap:cap?.kind,capLimit:cap?.value,speed,input,cached,output,latest:match,
        ...(usage?{usage}:{}),
        hit:complete && input>0 && cached<=input ? cached/input : undefined,
        cost:successes && Number.isFinite(cost) ? cost : undefined,
        today:columns.has('created_at') && columns.has('total_cost_usd') ? today : undefined};
    });
  } finally { db.close(); }
}

// Cache just the other sessions. The selected session can change on each poll.
function projectSpend(file) {
  let cache;
  return (rows,selected,reading,now=Date.now())=>{
    if (!Number.isFinite(reading.today)) return;
    const [from,until]=localDay(now);
    const ids=rows.filter(r=>r.id!==selected).map(r=>'codex_'+r.id).sort();
    if (!ids.length) return reading.today;
    const key=from+'|'+ids.join('|');
    if (!cache || cache.key!==key || now<cache.at || now-cache.at>=1000) {
      const db=new DatabaseSync(file,{readOnly:true,allowExtension:false});
      try {
        db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=50');
        const index=sessionIndex(db);
        let other=0;
        // Stay below SQLite's parameter limit and skip unrelated workspaces.
        for (let i=0;i<ids.length;i+=500) {
          const batch=ids.slice(i,i+500);
          const query=db.prepare("SELECT l.total_cost_usd FROM proxy_request_logs l "+index+
            "WHERE l.app_type='codex' AND l.data_source='proxy' AND l.status_code BETWEEN 200 AND 299 "+
            "AND l.created_at>=? AND l.created_at<? AND l.session_id IN ("+batch.map(()=>'?').join(',')+")");
          for (const r of query.iterate(from,until,...batch)) {
            other+=dollars(r.total_cost_usd) ?? NaN;
          }
        }
        cache={key,at:now,other};
      } finally { db.close(); }
    }
    if (Number.isFinite(cache.other)) return cache.other+reading.today;
  };
}

function usageText(reading,today) {
  if (!reading?.successes) return '';
  const money=n=>Number.isFinite(n) ? '$'+n.toFixed(2) : '—';
  const speed=Number.isFinite(reading.speed) ? Number(reading.speed.toFixed(1))+' tok/s' : '— tok/s';
  const hit=Number.isFinite(reading.hit) ? Math.round(reading.hit*100)+'%' : '—';
  return [speed,'命中 '+hit,'本会话 '+money(reading.cost),'今日 '+money(today)].join(' │ ');
}

function display(reading) {
  if (!reading?.attempts) return {text:'Codex —轮',level:'normal'};
  const {successes:calls,empty=0,cap,inputRounds}=reading;
  const rounds=(inputRounds?.branch ? inputRounds.main : inputRounds)?.assistant ?? 0;
  const level=cap || calls>=limits.calls || rounds>=limits.rounds ? 'error'
    : calls>=limits.calls-5 || rounds>=limits.rounds-5 ? 'warning' : 'normal';
  let text='Codex 成功'+calls+'次';
  if (inputRounds) text+=' · '+(inputRounds.branch?'子代理':'')+'估算 用户'+inputRounds.users+'轮/助手'+inputRounds.assistant+'轮';
  else if (empty) text+=' · 零用量'+empty+'次';
  return {text,remaining:Math.max(0,limits.calls-calls),level,
    foreground:level==='normal' && (inputRounds?.assistant ?? calls-empty)>=15 ? 'testing.iconPassed' : undefined};
}

module.exports={editorId,projectThreads,select,readCounts,display,projectSpend,usageText,inputRounds,limits};
