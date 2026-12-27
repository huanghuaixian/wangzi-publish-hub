// Only local AI video projects participate. No account access or remote requests.
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join, resolve, relative, sep } from 'node:path';
import { realpathSync } from 'node:fs';
const checkScript = process.env.PUBHUB_XHS_CHECK_SCRIPT || '';
const videos = process.env.PUBHUB_XHS_CHECK_VIDEOS_DIR || '';
const pythonBin = process.env.PUBHUB_PYTHON_BIN || 'python3';
const native = new Set(['xhs','douyin','channels','bilibili','youtube','x']);
function project(file) {
  if (!checkScript || !videos || !file || !resolve(file).startsWith(videos+sep)) return null;
  const rel = relative(videos,realpathSync(file)).split(sep);
  return rel.length >= 2 && rel[0] !== '..' ? join(videos,rel[0]) : null;
}
function local(payload) {
  return new Promise((done,reject)=>{
    const child=spawn(pythonBin,[checkScript],{
      env:{...process.env,PATH:'/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:'+process.env.PATH},
      stdio:['pipe','pipe','pipe']
    });
    let output='',error='';
    child.on('error',reject);
    child.stdout.on('data',v=>{output+=v;});
    child.stderr.on('data',v=>{error=(error+v).slice(-500);});
    child.stdin.on('error',reject);
    child.on('close',code=>[0,10,20].includes(code)?done({code,output:output.trim()}):reject(new Error(error||'本地预检未完成')));
    child.stdin.end(JSON.stringify(payload));
  });
}
export async function checkLocalVideo(job) {
  if(job.business_id!=='ai_media'||job.demo||!native.has(job.platform)) return null;
  const root=project(job.asset_path);
  if(!root) return null;
  const covers=JSON.parse(job.cover_set||'{}')||{};
  const ratios=Array.isArray(job.copy.cover_ratios)?job.copy.cover_ratios:Object.keys(covers);
  const paths=ratios.map(k=>covers[k]||covers[k.replace('x',':')]).map(v=>typeof v==='string'?v:v?.path);
  if(paths.some(f=>!f||project(f)!==root)) throw new Error('封面缺失或不属于本项目');
  const keys=['title','shortTitle','short_title','body','description','desc','caption','text','intro','summary','chapters','tags','hashtags','topics','pinned_comment'];
  const copy=Object.fromEntries(keys.map(k=>[k,job.copy[k]]));
  const {code,output}=await local({action:'check',root,video:job.asset_path,covers:paths,copy,sha256:job.sha256,
    platform:job.platform,account:job.account_id,content_id:job.project_id,suffix:'-工作台-'+job.id});
  return {id:'xhs-check',label:'成片、封面和当前发布文案',status:code===0?'pass':code===10?'warn':'fail',detail:output};
}
export async function recordLocalVideo(db,jobId,postId=null,snapshot=null) {
  try {
    const row=db.prepare(`SELECT p.account_id AS account,p.platform,p.project_id AS content_id,p.published_at,
      p.remote_id AS note_id,j.id,a.path,a.sha256 FROM posts p JOIN jobs j ON j.id=p.job_id
      JOIN projects r ON r.id=p.project_id JOIN assets a ON a.id=j.asset_id JOIN accounts ac ON ac.id=p.account_id
      WHERE r.business_id='ai_media' AND ac.business_id=r.business_id AND a.business_id=r.business_id
      AND p.demo=0 AND p.state='published' AND j.project_id=p.project_id AND j.account_id=p.account_id
      AND (p.job_id=? OR p.id=?)`).get(jobId,postId);
    if(!row) return;
    const root=project(row.path);
    if(!root) return;
    await local({...row,root,action:'record',suffix:'-工作台-'+row.id,snapshot:snapshot||{}});
  } catch(error) {
    // Never turn a successful publication into a retry.
    console.warn('xhs-check 回流待补录',jobId,postId,error.message);
  }
}
