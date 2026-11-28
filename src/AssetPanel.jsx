import React, {useEffect, useRef, useState} from 'react';
import {Button, Field, Hint, Icon, postOptions, request, roles} from './ui';

async function readReference(file) {
  if (!['image/png','image/webp','image/jpeg'].includes(file.type)) throw Error('请选择 PNG、JPG 或 WebP 图片。');
  if (file.size>20*1024*1024) throw Error('单张参考图上限为 20 MB。');
  const url=URL.createObjectURL(file);
  try{
    const img=new Image();img.src=url;await img.decode();
    const scale=Math.min(1,960/Math.max(img.width,img.height));
    const canvas=document.createElement('canvas');canvas.width=Math.max(1,Math.round(img.width*scale));canvas.height=Math.max(1,Math.round(img.height*scale));
    const ctx=canvas.getContext('2d');ctx.fillStyle='#fff';ctx.fillRect(0,0,canvas.width,canvas.height);ctx.drawImage(img,0,0,canvas.width,canvas.height);
    return canvas.toDataURL('image/jpeg',.82);
  }finally{URL.revokeObjectURL(url)}
}
const statuses={pending:'任务排队中',running:'正在生成模型',succeeded:'模型已就绪',failed:'模型生成失败'};
const safeModelUrl=value=>{try{const u=new URL(value);return u.protocol==='https:'?u.href:undefined}catch{return undefined}};
export default function AssetPanel({project,selected,setSelected,capabilities,saveMedia,goScene}){
  const fileInput=useRef(null), saveRef=useRef(saveMedia);saveRef.current=saveMedia;
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[retry,setRetry]=useState(0);
  const asset=project.spec.assets.find(a=>a.id===selected)||project.spec.assets[0];
  const data=project.media?.[asset?.id]||{}, job=data.job, id=asset?.id;
  const pid=project.id, terminal=job?.status==='succeeded'||job?.status==='failed';
  useEffect(()=>{setError('')},[pid,id]);
  useEffect(()=>{
    if(!job?.id||terminal||!capabilities.image3d)return;
    let timer,stopped=false;
    const poll=async()=>{try{
      const next=await request('/api/models/'+encodeURIComponent(job.id));
      if(stopped)return;
      saveRef.current(pid,id,{job:{...next,id:job.id}});
      if(!['succeeded','failed'].includes(next.status))timer=setTimeout(poll,4500);
    }catch(e){if(!stopped)setError(e.message)}};
    void poll();return()=>{stopped=true;clearTimeout(timer)};
  },[pid,id,job?.id,terminal,retry,capabilities.image3d]);
  async function upload(file){if(!file)return;setBusy(true);setError('');try{const image=await readReference(file);saveMedia(pid,id,{image,imageName:file.name,job:null})}catch(e){setError(e.message)}finally{setBusy(false);if(fileInput.current)fileInput.current.value=''}}
  async function start(){
    setError('');setBusy(true);try{const next=await request('/api/models',postOptions({image:data.image}));if(!next.id)throw Error('服务没有返回任务编号。');saveMedia(pid,id,{job:{id:next.id,status:'pending',progress:0}})}catch(e){setError(e.message)}finally{setBusy(false)}
  }
  return <div className="asset-layout"><section className="panel detail-panel"><div className="section-heading"><div><h2>资产清单</h2><p>选择一个对象，整理美术描述和参考图。</p></div><span className="count">{project.spec.assets.length}</span></div>
  <div className="asset-list">{project.spec.assets.map(a=><button className={'asset-row '+(asset?.id===a.id?'chosen':'')} key={a.id} onClick={()=>setSelected(a.id)}><span className="object-chip" style={{'--object-color':a.color}}><Icon name={roles[a.role]?.icon}/></span><span><strong>{a.name||'未命名对象'}</strong><small>{roles[a.role]?.name}</small></span><Icon name="right" size={15}/></button>)}</div>
  {!project.spec.assets.length&&<p>场景中还没有对象。</p>}<Button icon="scene" onClick={goScene}>编辑场景对象</Button></section>
  {asset&&<section className="panel detail-panel"><div className="section-heading"><div><h2>{asset.name||'未命名对象'}</h2><p>参考图会缩放至最长边 960 像素，随项目保存在本浏览器。</p></div></div>
   <Field label="美术描述"><textarea rows={3} placeholder="填写造型、配色、材质与视角要求…" value={data.note??''} onChange={e=>saveMedia(pid,id,{note:e.target.value})}/></Field>
   <input ref={fileInput} tabIndex="-1" className="sr-only" aria-label="选择资产参考图" type="file" accept="image/png,image/jpeg,image/webp" onChange={e=>upload(e.target.files?.[0])}/>
   <div className={'image-drop '+(data.image?'has-image':'')}>
    {data.image?<img src={data.image} alt={asset.name+' 的参考图'}/>:<Icon name="image" size={32}/>}
    <div><strong>{data.image?data.imageName:'单体资产参考图'}</strong><small>JPG、PNG、WebP · 单图 ≤ 20 MB</small></div>
    <Button icon="up" disabled={busy||!!job&&!terminal} onClick={()=>fileInput.current.click()}>{data.image?'更换参考图':'上传参考图'}</Button></div>
   <div className="model-job"><div className="section-heading"><div><h3>图生 3D 模型</h3><p>{capabilities.image3d?'生成时将向 Meshy 发送参考图，使用已配置账户额度。':'在本地服务配置 Meshy 密钥后，可将参考图生成 GLB 模型。'}</p></div><span className={'pill '+(capabilities.image3d?'green':'')}>{capabilities.image3d?'已配置':'未配置'}</span></div>
   <Button icon="cube" disabled={!data.image||!capabilities.image3d||busy||!!job&&!terminal} onClick={start}>{busy?'处理中…':job&&terminal?'重新生成模型':'生成 3D 模型'}</Button>
   {job&&<div className="job-status" role="status"><strong>{statuses[job.status]||'正在读取状态'}</strong>{!terminal&&<progress max="100" value={Number.isFinite(job.progress)?job.progress:undefined}/>} {job.error&&<span>{job.error}</span>}{safeModelUrl(job.modelUrl)&&<a className="btn btn-default" href={safeModelUrl(job.modelUrl)} download target="_blank" rel="noreferrer"><Icon name="download" size={16}/>下载 GLB 模型</a>}</div>}
   <p className="fineprint">场景使用可编辑的基础模型。生成的 GLB 可下载后导入工程。</p></div>
   {error&&<><Hint error>{error}</Hint>{job&&!terminal&&<Button icon="refresh" onClick={()=>{setError('');setRetry(n=>n+1)}}>重新查询任务</Button>}</>}
  </section>}</div>
}
