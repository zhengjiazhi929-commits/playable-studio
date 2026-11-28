import {strToU8,zipSync} from 'fflate';
import {floorParts,modelParts,worldBounds} from './workshop.js';
import {controllerSource} from './project-template/controller.js';

const primitiveFile='1263d74c-8167-4928-91a6-4e2672411f47';
const meshes={box:'a804a',cylinder:'8abdc',sphere:'17020'};
const effect='c8f66d17-351a-48da-a12c-0212d28575c4';
const standardLayer=1073741824;
const vector=(x,y,z)=>({__type__:'cc.Vec3',x,y,z});
const ref=index=>({__id__:index});
const asset=(uuid,type)=>({__uuid__:uuid,__expectedType__:type});
const white={__type__:'cc.Color',r:255,g:250,b:236,a:255};

function uuid(key) {
  // Stable namespaces keep node and asset references intact across exports of a revision.
  const bytes=new TextEncoder().encode('playable-workshop/v1/'+key);
  const words=[2166136261,2246822507,3266489917,668265263].map(seed=>{
    let word=seed;
    for(const value of bytes){word^=value;word=Math.imul(word,16777619);word^=word>>>13;}
    return (word>>>0).toString(16).padStart(8,'0');
  }).join('');
  return words.slice(0,8)+'-'+words.slice(8,12)+'-5'+words.slice(13,16)+'-b'+words.slice(17,20)+'-'+words.slice(20);
}
function scriptType(uuidValue) {
  const chars='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const hex=uuidValue.replaceAll('-','');let result=hex.slice(0,5);
  for(let i=5;i<hex.length;i+=3){const n=parseInt(hex.slice(i,i+3),16);result+=chars[n>>6]+chars[n&63];}
  return result;
}
function quat(pitch=0,yaw=0){
  const x=pitch*Math.PI/360,y=yaw*Math.PI/360;
  return {__type__:'cc.Quat',x:Math.sin(x)*Math.cos(y),y:Math.cos(x)*Math.sin(y),z:-Math.sin(x)*Math.sin(y),w:Math.cos(x)*Math.cos(y)};
}
function color(hex){
  const [r,g,b]=[1,3,5].map(i=>parseInt(hex.slice(i,i+2),16));
  return {__type__:'cc.Color',r,g,b,a:255};
}
function metadata(id,importer){
  const versions={directory:'1.2.0',scene:'1.1.50',typescript:'4.0.24',json:'1.0.0',material:'1.0.21'};
  return {ver:versions[importer],importer,imported:true,uuid:id,files:['directory','typescript'].includes(importer)?[]:['.json'],subMetas:{},userData:{}};
}
function sceneData(spec){
  const sceneId=uuid('scene'), scriptId=uuid('script'), settingsId=uuid('settings');
  const layout=[{__type__:'cc.SceneAsset',_name:'Workshop',_objFlags:0,_native:'',scene:ref(1)},
    {__type__:'cc.Scene',_name:'Workshop',_objFlags:0,_parent:null,_children:[],_components:[],_active:true,_prefab:null,_id:sceneId,
      _lpos:vector(0,0,0),_lrot:quat(),_lscale:vector(1,1,1),autoReleaseAssets:false}];
  const add=o=>{layout.push(o);return layout.length-1;};
  const node=(key,name,parent=1,x=0,y=0,z=0,w=1,h=1,d=1,pitch=0,yaw=0)=>{
    const at=add({__type__:'cc.Node',_name:name,_id:uuid('node/'+key),_objFlags:0,_parent:ref(parent),_children:[],_components:[],_active:true,_prefab:null,
      _lpos:vector(x,y,z),_lrot:quat(pitch,yaw),_lscale:vector(w,h,d),_mobility:0,_layer:standardLayer,_euler:vector(pitch,yaw,0)});
    layout[parent]._children.push(ref(at));return at;
  };
  const attach=(parent,key,type,props)=>{
    const at=add({__type__:type,_name:'',_id:uuid('component/'+key),_objFlags:0,node:ref(parent),_enabled:true,__prefab:null,...props});
    layout[parent]._components.push(ref(at));return at;
  };
  const colors=new Set();
  const parts=(group,key,list)=>list.map((p,i)=>{
    const at=node(key+'-'+i,p.shape+' '+(i+1),group,p.x,p.y,p.z,p.w,p.h,p.d);
    const materialColor=p.color.toLowerCase();
    colors.add(materialColor);
    attach(at,key+'-'+i,'cc.MeshRenderer',{_materials:[asset(uuid('material/'+materialColor),'cc.Material')],_mesh:asset(primitiveFile+'@'+meshes[p.shape],'cc.Mesh'),
      _shadowCastingMode:1,_shadowReceivingMode:1,_enableMorph:false});
    return at;
  });
  const world=node('workshop','Workshop layout'), roles={player:[],source:[],delivery:[],decoration:[]};
  for(const a of spec.assets){
    const at=node('asset/'+a.id,a.name,world,a.x,0,a.z);
    roles[a.role].push(at);parts(at,'model/'+a.id,modelParts(a));
  }
  const bounds=worldBounds(spec.assets),cx=(bounds.left+bounds.right)/2,cz=(bounds.back+bounds.front)/2;
  const floor=node('floor','Workshop floor');
  const [ground]=parts(floor,'floorpart',floorParts(bounds));
  layout[ground]._name='Floor bounds';
  const w=bounds.right-bounds.left,d=bounds.front-bounds.back;
  const camera=node('camera','Main Camera',1,cx+12,12.46,cz+15,1,1,1,-32,38.66);
  attach(camera,'camera','cc.Camera',{_projection:0,_priority:0,_fov:45,_fovAxis:0,_orthoHeight:Math.max(4.8,.46*(w+d)),
    _near:.1,_far:5000,_color:color('#e3ede2'),_depth:1,_stencil:0,_clearFlags:7,_rect:{__type__:'cc.Rect',x:0,y:0,width:1,height:1},
    _aperture:19,_shutter:7,_iso:0,_screenScale:1,_visibility:standardLayer,_targetTexture:null});
  const sun=node('sun','Workshop Light',1,cx-5,14,cz+7,1,1,1,-54,-35);
  attach(sun,'sun','cc.DirectionalLight',{_color:white,_useColorTemperature:false,_illuminanceHDR:65000,_illuminance:65000,_illuminanceLDR:1.7,_shadowEnabled:false});
  const globals=add({__type__:'cc.SceneGlobals'});layout[1]._globals=ref(globals);
  layout[globals].ambient=ref(add({__type__:'cc.AmbientInfo',_skyColorHDR:{__type__:'cc.Vec4',x:.81,y:.87,z:.82,w:1},
    _skyIllumHDR:20000,_skyColorLDR:{__type__:'cc.Vec4',x:.81,y:.87,z:.82,w:1},_skyIllumLDR:.82}));
  layout[globals].shadows=ref(add({__type__:'cc.ShadowsInfo',_enabled:false}));
  layout[globals]._skybox=ref(add({__type__:'cc.SkyboxInfo',_enabled:false,_useIBL:false}));
  layout[globals].fog=ref(add({__type__:'cc.FogInfo',_enabled:false}));
  const controller=node('controller','Workshop gameplay');
  attach(controller,'controller',scriptType(scriptId),{settings:asset(settingsId,'cc.JsonAsset'),player:ref(roles.player[0]),
    sources:roles.source.map(ref),deliveries:roles.delivery.map(ref),cameraNode:ref(camera),ground:ref(ground)});
  return {layout,colors,sceneId,settingsId,scriptId};
}

export function buildProjectFiles(spec){
  const {assets,runtime}=spec;
  if(!Array.isArray(assets)||new Set(assets.map(a=>a.id)).size!==assets.length||
    assets.some(a=>!['player','source','delivery','decoration'].includes(a.role)||!Number.isFinite(a.x)||!Number.isFinite(a.z)||!/^#[0-9a-f]{6}$/i.test(a.color))||
    assets.filter(a=>a.role==='player').length!==1||!assets.some(a=>a.role==='source')||!assets.some(a=>a.role==='delivery'))throw new Error('场景需要一个玩家、至少一个取货点和交付点，以及有效的颜色和位置。');
  if(!runtime||!Number.isInteger(runtime.goal)||runtime.goal<1||!Number.isInteger(runtime.capacity)||runtime.capacity<1||
    !Number.isFinite(runtime.reward)||runtime.reward<0||!['auto','tap'].includes(runtime.interaction)) throw new Error('请确认目标、容量、奖励和交互方式。');
  const {layout,colors,sceneId,scriptId,settingsId}=sceneData(spec);
  const files={};
  const write=(name,data)=>{files[name]=strToU8(typeof data==='string'?data:JSON.stringify(data,null,2)+'\n');};
  const file=(name,contents,id,importer)=>{write(name,contents);write(name+'.meta',metadata(id,importer));};
  write('package.json',{name:'playable-workshop',uuid:uuid('project/'+spec.title),type:'3d',version:'1.0.0',creator:{version:'3.8.8'}});
  write('tsconfig.json',{extends:'./temp/tsconfig.cocos.json',compilerOptions:{strict:false}});
  write('settings/v2/packages/project.json',{__version__:'1.0.1',general:{designResolution:{width:960,height:640,fitWidth:true,fitHeight:true}}});
  write('settings/v2/packages/builder.json',{__version__:'1.3.5',common:{platform:'web-mobile',startScene:sceneId,scenes:[{url:'db://assets/scenes/Workshop.scene',uuid:sceneId}]}});
  write('settings/v2/packages/scene.json',{__version__:'1.0.6','scene-state':{'edit-scene':'db://assets/scenes/Workshop.scene'}});
  for(const name of ['scenes','scripts','config','materials'])write('assets/'+name+'.meta',metadata(uuid('directory/'+name),'directory'));
  file('assets/scenes/Workshop.scene',layout,sceneId,'scene');
  file('assets/config/game.json',spec,settingsId,'json');
  file('assets/scripts/WorkshopController.ts',controllerSource,scriptId,'typescript');
  for(const hex of colors){
    file('assets/materials/'+hex.slice(1)+'.mtl',{__type__:'cc.Material',_name:hex,_objFlags:0,_native:'',
      _effectAsset:asset(effect,'cc.EffectAsset'),_techIdx:0,_defines:[{}],_states:[{}],_props:[{albedo:color(hex),roughness:.83,metallic:0}]},uuid('material/'+hex),'material');
  }
  write('README.md','# '+spec.title+'\n\n此工程适用于 Cocos Creator 3.8.8。解压后通过 Dashboard 打开工程文件夹，然后在资源面板打开 assets/scenes/Workshop.scene。\n\n在 Workshop layout 下可独立移动各角色与工作站，其下的基础网格组成可编辑模型。assets/config/game.json 保存策划规格与数值，assets/scripts/WorkshopController.ts 实现搬运、交付、计分、完成与重开。运行时读取已保存场景中的物体位置。\n\n点击地面或工作站移动，也可以使用方向键。点击交互模式支持点击工作站或靠近后按空格。完成目标后点击画面或按 R 重玩。\n\n如需网页包，可在编辑器里将 Workshop 场景设为启动场景并选择 Web Mobile 构建。此下载包含可编辑源码与场景。\n');
  return files;
}
export function buildProjectZip(spec) {return zipSync(buildProjectFiles(spec),{level:6});}
export function downloadProject(spec){
  const blob=new Blob([buildProjectZip(spec)],{type:'application/zip'});
  const url=URL.createObjectURL(blob),link=document.createElement('a');
  const title=(String(spec.title||'Workshop').replace(/[^\p{L}\p{N}_-]+/gu,'-').slice(0,80)||'Workshop');
  link.href=url;link.download=title+'-Cocos-3.8.8.zip';
  document.body.appendChild(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),5000);
}
