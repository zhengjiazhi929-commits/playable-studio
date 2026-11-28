// Small, original primitive models shared by the Web preview and the Cocos exporter.
export const floorColor = '#d4e2d8';
export const interactionDistance = 1.48;
export const walkSpeed = 4.6;

export function worldBounds(assets) {
  const xs = assets.map(a => a.x);
  const zs = assets.map(a => a.z);
  return {
    left: Math.min(-3, ...xs) - 1.8, right: Math.max(3, ...xs) + 1.8,
    back: Math.min(-2, ...zs) - 1.8, front: Math.max(2, ...zs) + 1.8,
  };
}

function part(shape, color, x, y, z, w, h, d) {
  return {shape, color, x, y, z, w, h, d};
}
const box = (c,x,y,z,w,h,d) => part('box',c,x,y,z,w,h,d);
const cylinder = (c,x,y,z,w,h,d=w) => part('cylinder',c,x,y,z,w,h,d);
const orb = (c,x,y,z,w,h,d=w) => part('sphere',c,x,y,z,w,h,d);
function parcel(x,y,z,w=.6,h=.38,d=.48) {
  return [
    box('#c9935b', x,y+h/2,z,w,h,d),
    box('#f6cf92', x,y+h+.006,z,w*.18,.016,d+.008),
    box('#f6cf92', x,y+h/2,z+d/2+.004,w*.18,h,.012),
  ];
}
export function modelParts({role,color,name=''}) {
  const baker=/面包师|厨师|baker|chef/i.test(name);
  if(role==='source' && /烤炉|烤箱|oven|bakery/i.test(name))return [
    box('#94765b',0,.19,0,1.65,.36,1.22), box(color,0,.84,0,1.72,1.06,1.18),
    box('#f4d7ac',0,1.43,0,1.85,.14,1.31), box('#a76e4b',.47,1.79,-.22,.34,.62,.37),
    box('#7d6250',.47,2.09,-.22,.43,.095,.46),box('#714e39',0,.85,.604,1.24,.69,.07),
    box('#382f32',0,.87,.644,1.06,.47,.035),box('#de9b47',0,.65,.678,1.02,.045,.09),
    orb('#e9ac55',-.25,.79,.67,.38,.19,.14),orb('#edb667',.20,.78,.67,.36,.17,.14),
    box('#b79269',0,.46,.74,1.5,.08,.31),cylinder('#c7c4ae',-.63,1.53,.23,.19,.10),
  ];
  if (role === 'player') return [
    box('#424c51',-.16,.12,.03,.24,.23,.3), box('#424c51',.16,.12,.03,.24,.23,.3),
    box(color,0,.53,0,.55,.61,.39), box('#eeb68d',0,.99,0,.43,.39,.38),
    box('#624436',0,1.17,-.02,.47,.12,.41), box(baker?'#fff4db':color,0,1.26,0,.5,.11,.43),
    ...(baker?[orb('#fff7e6',-.14,1.38,0,.38,.30,.37),orb('#fff4db',.10,1.40,0,.4,.32,.40)]:[]),
    box(color,0,1.19,.18,.50,.06,.25), box('#f1bb90',-.36,.5,.02,.14,.34,.18),
    box('#f1bb90',.36,.5,.02,.14,.34,.18), box('#525251',-.10,1.02,.194,.04,.05,.018),
    box('#525251',.10,1.02,.194,.04,.05,.018),
  ];
  if (role === 'source') {
    const structure=[];
    for(const x of [-.81,.81]) for(const z of [-.36,.36]) structure.push(box(color,x,.93,z,.105,1.82,.105));
    for(const y of [.25,.88,1.56]) structure.push(box('#865b41',0,y,0,1.8,.115,.84));
    return [...structure,...parcel(-.48,.94,.005,.51,.4,.54),...parcel(.23,.94,.02,.71,.45,.53),
      ...parcel(-.33,.32,.02,.86,.39,.55),...parcel(.45,.32,.03,.48,.39,.54),
      box(color,0,1.72,-.25,1.76,.20,.09),box('#fff3c7',0,1.735,-.193,.6,.06,.032)];
  }
  if (role === 'delivery') return [
    box('#435457',0,.13,0,1.96,.18,1.16),box(color,0,.57,0,1.85,.78,1.06),
    box('#e5ccb0',0,1.03,0,2.05,.14,1.26),box('#406865',0,.61,.545,1.55,.48,.028),
    box('#f4d981',0,.7,.567,.48,.055,.025),box('#424f52',.57,1.12,-.25,.36,.12,.28),
    box('#4a5659',.57,1.32,-.25,.47,.31,.095),box('#afd8c6',.57,1.33,-.196,.34,.19,.018),
    ...parcel(-.38,1.105,.05,.73,.35,.54),
  ];
  return [cylinder('#b57153',0,.22,0,.51,.44),cylinder('#e3ad86',0,.41,0,.56,.095),
    cylinder('#7a5e40',0,.63,0,.095,.6),orb(color,-.13,.86,.01,.55,.68,.53),
    orb(color,.17,1.05,-.035,.47,.73,.47),orb('#c0d39d',.02,1.24,-.04,.4,.47,.4)];
}

export function floorParts(bounds) {
  const {left,right,back,front}=bounds;
  const x=(left+right)/2,z=(back+front)/2,w=right-left,d=front-back;
  const pieces=[box('#a2b9ae',x,-.23,z,w,.38,d),box(floorColor,x,-.026,z,w,.065,d)];
  // Wide lightweight joints stay legible even in a small project card.
  const spacing=Math.max(1.45,Math.max(w,d)/18);
  for(let dx=left+spacing;dx<right-.1;dx+=spacing) pieces.push(box('#bccfc3',dx,.009,z,.014,.008,d-.08));
  for(let dz=back+spacing;dz<front-.1;dz+=spacing) pieces.push(box('#bccfc3',x,.009,dz,w-.08,.008,.014));
  return pieces;
}

export function initialProgress() { return {carried:0,delivered:0,coins:0,complete:false}; }
export function interactProgress(progress, role, runtime) {
  if(progress.complete) return progress;
  const remaining = Math.max(0,runtime.goal-progress.delivered);
  if(role === 'source' && progress.carried < Math.min(runtime.capacity,remaining)) {
    return {...progress,carried:progress.carried+1};
  }
  if(role === 'delivery' && progress.carried>0) {
    const count=Math.min(progress.carried,remaining), delivered=progress.delivered+count;
    return {carried:progress.carried-count,delivered,coins:progress.coins+runtime.reward*count,complete:delivered>=runtime.goal};
  }
  return progress;
}
