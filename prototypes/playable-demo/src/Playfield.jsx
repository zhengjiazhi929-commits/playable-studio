import React, {useEffect, useRef, useState} from 'react';
import * as THREE from 'three';
import {floorParts, initialProgress, interactProgress, interactionDistance, modelParts, walkSpeed, worldBounds} from './workshop.js';
import './playfield.css';

const stationRoles = new Set(['source','delivery']);
const up = new THREE.Vector3(0,1,0);
const plane = new THREE.Plane(up,0);
const outline = '#acc3b6';

function addParts(group, parts, geometries, materials) {
  for(const part of parts){
    if(!materials.has(part.color)) materials.set(part.color,new THREE.MeshStandardMaterial({color:part.color,roughness:.83}));
    const mesh=new THREE.Mesh(geometries[part.shape],materials.get(part.color));
    mesh.position.set(part.x,part.y,part.z);
    mesh.scale.set(part.w,part.h,part.d);
    mesh.castShadow=part.y>.05;
    mesh.receiveShadow=true;
    group.add(mesh);
  }
}

function fitCamera(camera,bounds,width,height){
  const {left,right,back,front}=bounds;
  const center=new THREE.Vector3((left+right)/2,.46,(back+front)/2);
  camera.position.copy(center).add(new THREE.Vector3(12,12,15));
  camera.lookAt(center);
  camera.updateMatrixWorld();
  const corners=[];
  for(const x of [left,right])for(const z of [back,front])for(const y of [-.45,1.8]){
    corners.push(new THREE.Vector3(x,y,z).applyMatrix4(camera.matrixWorldInverse));
  }
  const w=Math.max(...corners.map(p=>Math.abs(p.x))), h=Math.max(...corners.map(p=>Math.abs(p.y)));
  const aspect=width/height, size=Math.max(h,w/aspect)*1.075;
  camera.left=-size*aspect;camera.right=size*aspect;camera.top=size;camera.bottom=-size;
  camera.updateProjectionMatrix();
}

export default function Playfield({spec,playing=false,onWin,selectedId,onSelect}) {
  const host=useRef(null), rendererRef=useRef(null), actions=useRef(null), finish=useRef(onWin), select=useRef(onSelect), selected=useRef(selectedId);
  const [progress,setProgress]=useState(initialProgress);
  const [failed,setFailed]=useState(false);
  const visualState=JSON.stringify([spec?.assets,spec?.runtime]);
  const nextStation=spec?.assets?.find(a=>a.role===(progress.carried?'delivery':'source'))?.name || (progress.carried?'交付点':'取货点');
  useEffect(()=>()=>{rendererRef.current?.dispose();rendererRef.current?.forceContextLoss();rendererRef.current=null;},[]);
  finish.current=onWin;select.current=onSelect;selected.current=selectedId;
  useEffect(()=>{actions.current?.highlight?.(selectedId);},[selectedId]);
  useEffect(()=>{
    const element=host.current;
    if(!element || !spec) return;
    const assets=spec.assets||[], runtime=spec.runtime, bounds=worldBounds(assets);
    const world=new THREE.Scene();
    const camera=new THREE.OrthographicCamera(-8,8,7,-7,.1,5000);
    const geometries={box:new THREE.BoxGeometry(1,1,1),cylinder:new THREE.CylinderGeometry(.5,.5,1,12),sphere:new THREE.SphereGeometry(.5,12,8)};
    const materials=new Map(),objects=new Map();
    const floor=new THREE.Group();
    addParts(floor,floorParts(bounds),geometries,materials);world.add(floor);
    for(const asset of assets){
      const group=new THREE.Group();
      group.position.set(asset.x,0,asset.z);group.userData.asset=asset;
      addParts(group,modelParts(asset),geometries,materials);world.add(group);objects.set(asset.id,group);
    }
    const player=assets.find(a=>a.role==='player');
    const avatar=objects.get(player?.id);
    const stations=assets.filter(a=>stationRoles.has(a.role));
    const hemi=new THREE.HemisphereLight(0xfff6e8,0xd4dccc,2.35);
    const light=new THREE.DirectionalLight(0xfff4df,2.35);
    const span=Math.max(bounds.right-bounds.left,bounds.front-bounds.back);
    const cx=(bounds.left+bounds.right)/2,cz=(bounds.back+bounds.front)/2;
    light.position.set(cx-5,14,cz+7);light.target.position.set(cx,0,cz);
    light.castShadow=true;light.shadow.mapSize.set(1024,1024);light.shadow.bias=-.0007;
    Object.assign(light.shadow.camera,{left:-span,right:span,top:span,bottom:-span,near:.1,far:Math.max(70,span*4)});
    world.add(hemi,light,light.target);
    let state=initialProgress(),target=null,request=null,preferredStation=null,cooldown=0,raf=0,renderer;
    const keys=new Set(),ray=new THREE.Raycaster(),point=new THREE.Vector3();
    let last=performance.now();
    setProgress(state);
    function disposeWorld(){
      Object.values(geometries).forEach(g=>g.dispose());
      materials.forEach(m=>m.dispose());
      light.shadow.map?.dispose();
    }
    try{
      renderer=rendererRef.current || new THREE.WebGLRenderer({alpha:true,antialias:true,powerPreference:'low-power'});
      rendererRef.current=renderer;
    }catch{
      setFailed(true);disposeWorld();return;
    }
    setFailed(false);
    renderer.setClearColor(0x000000,0);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio||1,1.75));
    renderer.shadowMap.enabled=true;renderer.shadowMap.type=THREE.PCFSoftShadowMap;
    renderer.outputColorSpace=THREE.SRGBColorSpace;
    const canvas=renderer.domElement;
    canvas.setAttribute('aria-label',playing?'可交互的 3D 商品工坊':'3D 工坊场景预览');
    canvas.tabIndex=playing?0:-1;canvas.style.touchAction=playing?'none':'auto';
    element.appendChild(canvas);
    const resize=()=>{
      const {width,height}=element.getBoundingClientRect();
      if(width<1||height<1)return;
      renderer.setSize(width,height,false);fitCamera(camera,bounds,width,height);
      renderer.render(world,camera);
    };
    const observer=new ResizeObserver(resize);observer.observe(element);resize();
    const apply=station=>{
      const next=interactProgress(state,station.role,runtime);
      if(next===state)return;
      state=next;setProgress(next);
      if(next.complete){target=null;request=null;keys.clear();finish.current?.(next);}
    };
    const restart=()=>{
      state=initialProgress();setProgress(state);target=request=preferredStation=null;cooldown=0;keys.clear();
      if(avatar){avatar.position.set(player.x,0,player.z);avatar.rotation.y=0;}
      canvas.focus({preventScroll:true});
    };
    let selectionBox=null;
    const highlight=id=>{
      if(selectionBox){world.remove(selectionBox);selectionBox.geometry.dispose();selectionBox.material.dispose();selectionBox=null;}
      const object=objects.get(id);
      if(!playing&&object){
        selectionBox=new THREE.BoxHelper(object,0x397f68);
        world.add(selectionBox);
      }
      renderer.render(world,camera);
    };
    actions.current={restart,highlight};
    if(selected.current)highlight(selected.current);
    const nearest=()=>avatar && stations.map(a=>({a,d:Math.hypot(a.x-avatar.position.x,a.z-avatar.position.z)}))
      .filter(s=>s.d<=interactionDistance).sort((a,b)=>a.d-b.d)[0]?.a;
    function pointer(e){
      if(e.button>0)return;
      if(playing)canvas.focus({preventScroll:true});
      const rect=canvas.getBoundingClientRect();
      ray.setFromCamera({x:(e.clientX-rect.left)/rect.width*2-1,y:1-(e.clientY-rect.top)/rect.height*2},camera);
      if(!playing){
        const picked=ray.intersectObjects([...objects.values()],true)[0]?.object.parent?.userData?.asset;
        if(picked)select.current?.(picked.id);
        return;
      }
      if(!avatar||state.complete)return;
      const hit=ray.intersectObjects(stations.map(a=>objects.get(a.id)),true)[0];
      const station=hit?.object.parent?.userData?.asset;
      preferredStation=null;
      if(station){request=station;target=new THREE.Vector3(station.x,0,station.z);return;}
      if(ray.ray.intersectPlane(plane,point)){
        request=null;target=point.clone();
        target.x=THREE.MathUtils.clamp(target.x,bounds.left+.35,bounds.right-.35);
        target.z=THREE.MathUtils.clamp(target.z,bounds.back+.35,bounds.front-.35);
      }
    }
    const accepted=new Set(['KeyW','KeyA','KeyS','KeyD','ArrowUp','ArrowLeft','ArrowDown','ArrowRight','Space','KeyR']);
    const down=e=>{
      if(!accepted.has(e.code))return;
      e.preventDefault();
      if(e.code==='KeyR'){if(!e.repeat)restart();return;}
      if(e.code==='Space'){
        const station=nearest();if(!e.repeat&&station&&runtime.interaction==='tap')apply(station);
      }else{keys.add(e.code);target=request=preferredStation=null;}
    };
    const release=e=>keys.delete(e.code);
    const clear=()=>keys.clear();
    canvas.addEventListener('pointerdown',pointer);
    if(playing){
      canvas.addEventListener('keydown',down);
      canvas.addEventListener('keyup',release);canvas.addEventListener('blur',clear);
      canvas.focus({preventScroll:true});
    }
    function frame(now){
      const dt=Math.min((now-last)/1000,.06);last=now;
      if(avatar && !state.complete){
        const horizontal=Number(keys.has('KeyD')||keys.has('ArrowRight'))-Number(keys.has('KeyA')||keys.has('ArrowLeft'));
        const vertical=Number(keys.has('KeyS')||keys.has('ArrowDown'))-Number(keys.has('KeyW')||keys.has('ArrowUp'));
        const pos=avatar.position;
        // Camera-relative keyboard input: right moves right on the screen.
        let dx=horizontal*.781+vertical*.625,dz=-horizontal*.625+vertical*.781;
        if(!dx&&!dz&&target){dx=target.x-pos.x;dz=target.z-pos.z;}
        const distance=Math.hypot(dx,dz);
        if(distance>.018){
          const step=target?Math.min(distance,walkSpeed*dt):walkSpeed*dt;
          pos.x=THREE.MathUtils.clamp(pos.x+dx/distance*step,bounds.left+.25,bounds.right-.25);
          pos.z=THREE.MathUtils.clamp(pos.z+dz/distance*step,bounds.back+.25,bounds.front-.25);
          avatar.rotation.y=Math.atan2(dx,dz);
        }else if(target)target=null;
        cooldown-=dt;
        if(request && Math.hypot(request.x-pos.x,request.z-pos.z)<=interactionDistance){
          preferredStation=request;
          if(runtime.interaction==='tap')apply(request);
          request=null;target=null;
        }
        if(runtime.interaction!=='tap' && cooldown<=0){
          const station=preferredStation && Math.hypot(preferredStation.x-pos.x,preferredStation.z-pos.z)<=interactionDistance ? preferredStation : nearest();
          if(station){apply(station);cooldown=.42;}
        }
      }
      renderer.render(world,camera);
      raf=requestAnimationFrame(frame);
    }
    if(playing)raf=requestAnimationFrame(frame);
    return ()=>{
      cancelAnimationFrame(raf);observer.disconnect();actions.current=null;
      canvas.removeEventListener('pointerdown',pointer);canvas.removeEventListener('keydown',down);
      canvas.removeEventListener('keyup',release);canvas.removeEventListener('blur',clear);
      if(selectionBox){selectionBox.geometry.dispose();selectionBox.material.dispose();}
      disposeWorld();renderer.renderLists.dispose();canvas.remove();
    };
  },[visualState,playing]);
  return <section className={'pf-world'+(playing?' pf-playing':' pf-preview')} style={{'--pf-outline':outline}} aria-label={playing?'工坊试玩':'项目场景'}>
    <div className="pf-mount" ref={host}/>
    {failed&&<div className="pf-unavailable">此浏览器未能启动 WebGL 3D 预览。</div>}
    {playing&&!failed&&spec&&<>
      <div className="pf-readout" role="status" aria-live="polite"><span>携带 <b>{progress.carried}/{spec.runtime.capacity}</b></span><span>交付 <b>{progress.delivered}/{spec.runtime.goal}</b></span><span>金币 <b>{progress.coins}</b></span></div>
      {progress.complete?<div className="pf-complete"><strong>交付目标已完成</strong><button onClick={()=>actions.current?.restart()}>再玩一次</button></div>:
      <div className="pf-help">{progress.carried?'前往「'+nextStation+'」交付商品':(spec.runtime.interaction==='tap'?'点击':'靠近')+'「'+nextStation+'」领取商品'}<small>方向键 / WASD 移动{spec.runtime.interaction==='tap'?' · 空格互动':''}</small></div>}
    </>}
  </section>;
}
export {Playfield};
