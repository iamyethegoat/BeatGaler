// Ported from Studio (src/gallery2-experimental/PEOPLE/sphereMath.ts) as it is.
// Screen-space incremental quaternion rotation. Do not accumulate Euler X/Y
// angles: applying a fixed X rotation after Y flips horizontal drag upside down.
export type Vec={x:number;y:number;z:number};
export type Q=Vec&{w:number};
export const IDENTITY:Q={x:0,y:0,z:0,w:1};
export function multiply(a:Q,b:Q):Q{return {w:a.w*b.w-a.x*b.x-a.y*b.y-a.z*b.z,x:a.w*b.x+a.x*b.w+a.y*b.z-a.z*b.y,y:a.w*b.y-a.x*b.z+a.y*b.w+a.z*b.x,z:a.w*b.z+a.x*b.y-a.y*b.x+a.z*b.w}}
export function dragRotation(q:Q,dx:number,dy:number):Q{
 const angle=Math.hypot(dx,dy);if(angle===0)return q;
 // Positive horizontal drag moves the front-facing point right;
 // positive vertical drag moves it down. Axes never rotate with the sphere.
 const s=Math.sin(angle/2)/angle;
 const r=multiply({x:-dy*s,y:dx*s,z:0,w:Math.cos(angle/2)},q);
 const n=Math.hypot(r.x,r.y,r.z,r.w);
 return {x:r.x/n,y:r.y/n,z:r.z/n,w:r.w/n};
}
export function rotate(q:Q,p:Vec):Vec{
 const t=multiply(multiply(q,{...p,w:0}),{x:-q.x,y:-q.y,z:-q.z,w:q.w});
 return {x:t.x,y:t.y,z:t.z};
}
export function fibonacci(count:number,random= Math.random):Vec[]{
 return Array.from({length:count},(_,i)=>{
  let phi=Math.acos(1-2*i/count)*180/Math.PI;
  let theta=(2*Math.PI/((1+Math.sqrt(5))/2)*i*180/Math.PI)%360;
  const poleBonus=Math.pow(Math.abs(phi-90)/90,.6)*35;
  phi=phi<90?Math.max(5,phi-poleBonus):Math.min(175,phi+poleBonus);
  phi=15+phi/180*150;
  theta=(theta+(random()-.5)*20)%360;
  phi=Math.max(0,Math.min(180,phi+(random()-.5)*10));
  const a=theta*Math.PI/180,b=phi*Math.PI/180;
  return {x:Math.sin(b)*Math.cos(a),y:Math.cos(b),z:Math.sin(b)*Math.sin(a)};
 });
}
// Scale/fade/collision rules from supplied SphereImageGrid, expressed in pixels.
/** `stretch`: how much wider than tall, to use the width of the page. */
export function projectSphere(points:Vec[],q:Q,radius:number,baseSize:number,stretch=1){
 const positions=points.map(p=>{
  const v=rotate(q,p),x=v.x*radius*stretch,y=v.y*radius,z=v.z*radius;
  // The old fixed pole exception (.4 vs .7) made the same identities
  // permanently larger, even at identical projected depth and distance.
  // Use one projection scale for every avatar; retain pole placement.
  const distanceRatio=Math.min(Math.hypot(v.x,v.y),1);
  const centerScale=Math.max(.3,1-distanceRatio*.7);
  const depthScale=(z+radius)/(2*radius);
  return {x,y,z,scale:centerScale*Math.max(.5,.8+depthScale*.3),opacity:z>-10?1:Math.max(0,(z+30)/20),visible:z>-30};
 });
 const adjusted=positions.map(p=>({...p}));
 for(let i=0;i<adjusted.length;i++){
  const p=adjusted[i];if(!p.visible)continue;
  const imageSize=baseSize*p.scale;let scale=p.scale;
  for(let j=0;j<adjusted.length;j++){
   if(i===j||!adjusted[j].visible)continue;
   const other=adjusted[j],distance=Math.hypot(p.x-other.x,p.y-other.y);
   const minDistance=(imageSize+baseSize*other.scale)/2+25;
   if(distance<minDistance&&distance>0)scale=Math.min(scale,scale*Math.max(.4,1-(minDistance-distance)/minDistance*.6));
  }
  p.scale=Math.max(.25,scale);
 }
 return adjusted;
}
/** A few people: a ring around the middle. */
export function ring(count:number):Vec[]{
 return Array.from({length:count},(_,i)=>{const a=2*Math.PI*i/count;return {x:Math.sin(a),y:0,z:Math.cos(a)}});
}
/** The ring seen from a little above: whoever is behind is higher, smaller and dimmer, never gone nor covered. */
export function projectRing(points:Vec[],q:Q,radiusX:number,radiusY:number){
 return points.map(p=>{const v=rotate(q,p),depth=(Math.max(-1,Math.min(1,v.z))+1)/2;return {x:v.x*radiusX,y:(v.y+v.z)*radiusY,z:v.z*100,scale:.6+.4*depth,opacity:.45+.55*depth,visible:true}});
}
