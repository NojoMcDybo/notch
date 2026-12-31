/** 3D-Controller der Controller-Karte: eigener kleiner WebGL-Zeichner, Studiolicht im Shader.
 *  Modelle kommen aus modelle.py. Zeichnet nur, wenn sich etwas bewegt.
 *  Auch Maus und Headset (geraete.py) werden damit gezeichnet. */
const VS=`#version 300 es
layout(location=0)in vec3 p;layout(location=1)in float a;layout(location=2)in vec3 n;
uniform mat4 M,V,P;out vec3 o,w,N,ON;out float A;
void main(){o=p*32767./3000.;vec4 q=V*(M*vec4(o,1.));w=q.xyz;ON=n;N=mat3(V)*mat3(M)*n;A=a;gl_Position=P*q;}`;
const FS=`#version 300 es
precision highp float;in vec3 o,w,N,ON;in float A;out vec4 F;
uniform vec3 C,E,EC;uniform vec4 R,L,D,DR,DC,G[6];uniform mat4 V;uniform sampler2D T;uniform float S;
// R: Rauheit, Metall, Riffelung, Klarlack · L: Hauptlicht, Kantenlicht, Lichtstreif, Grundlicht · D/DR/DC: Aufdruck · E: Richtung + Staerke des Leuchtens · G: Lichtschein gedrueckter Tasten
float sg(vec3 r,vec3 l,float k,float q){float s=1./(1./k+q*q*.55);return s/k*exp(s*(dot(r,l)-1.));}
vec3 env(vec3 r,float q){
 vec3 c=mix(vec3(.05),vec3(.30,.305,.32),smoothstep(-.7,.9,r.y))*L.w+vec3(.40,.405,.42)*L.x*smoothstep(-.35,.75,r.y+.35*r.z-.3*r.x)*smoothstep(.2,.95,r.z);
 c+=vec3(1.,.975,.94)*2.6*L.x*sg(r,normalize(vec3(-.50,.72,.55)),9.,q);
 c+=vec3(.80,.88,1.)*.75*L.x*sg(r,normalize(vec3(.75,.15,.62)),5.,q);
 c+=vec3(.72,.84,1.)*3.4*L.y*(sg(r,normalize(vec3(-.93,.22,-.30)),14.,q)+sg(r,normalize(vec3(.93,.30,-.26)),14.,q));
 float h=q*q*.9+.012,d=r.x-L.z;c+=vec3(1.)*1.5*exp(-d*d/h)*.012/h*smoothstep(-.5,.5,r.z+.4)*8.*S;return c;}
vec3 dif(vec3 n){
 vec3 c=mix(vec3(.05,.05,.054),vec3(.24,.243,.255),n.y*.5+.5)*L.w;
 float k=max(dot(n,normalize(vec3(-.50,.72,.55)))*.8+.2,0.),f=max(dot(n,normalize(vec3(.75,.15,.62)))*.7+.3,0.);
 c+=vec3(1.,.975,.94)*.98*L.x*k*k+vec3(.86,.92,1.)*.20*L.x*f;
 c+=vec3(.80,.89,1.)*.45*L.y*(max(dot(n,normalize(vec3(-.93,.22,-.30))),0.)+max(dot(n,normalize(vec3(.93,.30,-.26))),0.));
 float d=n.x-L.z;return c+vec3(.5)*exp(-d*d*14.)*S;}
void main(){
 vec3 n=normalize(N),v=normalize(-w),b=C;float q=R.x,ao=A;
 if(R.z>0.){vec2 t=vec2(o.x+o.y,o.x-o.y)*13.;float f=max(fwidth(t.x),fwidth(t.y)),m=(sin(t.x*3.14159)*sin(t.y*3.14159))*(1.-smoothstep(.15,.5,f));b*=1.+m*.10*R.z;q+=.06*m;}
 if(D.z>0.&&ON.z>.35){vec2 u=(o.xy-D.xy)/D.zw*.5+.5;if(all(greaterThan(u,vec2(0.)))&&all(lessThan(u,vec2(1.)))){float m=texture(T,mix(DR.xy,DR.zw,vec2(u.x,1.-u.y))).r;b=mix(b,DC.rgb,m*DC.a);q=mix(q,.35,m*DC.a);}}
 float nv=max(dot(n,v),0.),fr=pow(1.-nv,5.);vec3 r=reflect(-v,n),f0=mix(vec3(.04),b,R.y),k=f0+(max(vec3(1.-q),f0)-f0)*fr;
 float so=clamp(pow(nv+ao,1.+2.*(1.-q))-1.+ao,0.,1.);
 float lit=mix(.56,.98,smoothstep(-8.,6.,w.y-w.x*.45));   // Licht faellt von oben links ab
 vec3 c=b*(1.-R.y)*dif(n)*lit*mix(vec3(ao),vec3(1.),b*ao*.35)+env(r,q)*k*so;
 if(R.w>0.)c+=env(r,.08)*(.04+.96*fr)*R.w*so;
 // Ohrscheibe des Headsets (Riffelung -1): kreisfoermig gebuerstet, der Glanz laeuft als Faecher zur Mitte
 vec3 ax=vec3(sign(o.x)*.987,0.,-.159);if(R.z<0.&&dot(ON,ax)>.6){vec3 d=o-vec3(sign(o.x)*6.09,-4.,-.167);d-=ax*dot(d,ax);
  float l=length(d);vec3 m=mat3(V)*ax,t=mat3(V)*d/max(l,.001);c=vec3(0.);for(int i=-4;i<5;i++)c+=env(reflect(-v,normalize(m+t*float(i)*.16)),.16);
  c*=b/9.*(1.+.05*sin(l*60.)*(1.-smoothstep(.2,.6,fwidth(l*10.))))*(1.-.5*smoothstep(.1,.02,abs(l-2.12)))*lit;}
 for(int i=0;i<6;i++){vec2 d=o.xy-G[i].xy;c+=EC*(b*.9+.03)*G[i].z*exp(-dot(d,d)/G[i].w)*mix(ao,1.,.35);}
 float g=E.z;if(dot(E.xy,E.xy)>.001){vec2 d=o.xy-D.xy;g*=smoothstep(.35,.95,dot(normalize(d+1e-4),normalize(E.xy)))*smoothstep(.15,.7,length(d));}
 c=mix(c,EC*(1.15+.5*nv)+env(r,q)*k*.4,clamp(g,0.,1.));
 c*=1.12;c=(c*(2.51*c+.03))/(c*(2.43*c+.59)+.14);F=vec4(pow(clamp(c,0.,1.),vec3(1./2.2)),1.);}`;

const hex=h=>[16,8,0].map(s=>Math.pow((parseInt(h,16)>>s&255)/255,2.2));
/** Werkstoffe: Farbe, Rauheit, Metall, Riffelung, Klarlack */
const m=(c,q=.5,me=0,g=0,cl=0)=>({c:hex(c),r:[q,me,g,cl]});
const INK={a:"A",b:"B",x:"X",y:"Y",view:"view",menu:"menu",share:"share"};
const LOOK={
 gamesir:{name:"GameSir G7 Pro",mat:{grips:m("a2a3aa",.70,0,1),plate:m("e9e9ed",.40),bump:m("b4b7bf",.24,.75),trig:m("84878f",.10,0,0,.7),well:m("8b8c92",.5),neck:m("57585e",.35,.6),cap:m("85868c",.78),btn:m("f0f0f3",.28,0,0,.25),home:m("0a0a0c",.12,0,0,.6),dpad:m("c2c5ce",.28,.7),core:m("0b0b0d",.7)},
  ink:INK,col:{a:"9a9ca4",b:"9a9ca4",x:"9a9ca4",y:"9a9ca4",view:"8c8e96",menu:"8c8e96",share:"8c8e96",m:"8c8e96"},inks:{m:"M",plate:"wort"},led:1},
 xbox:{name:"Xbox Controller",mat:{shell:m("2a2b2f",.58,0,.5),bridge:m("0c0c0e",.16,0,0,.7),bump:m("0e0e10",.18,0,0,.7),trig:m("222327",.5),well:m("141416",.35),neck:m("1c1c1f",.4),cap:m("26272b",.74),btn:m("101013",.16,0,0,.8),home:m("e9e9ee",.3),dpad:m("17171a",.20,0,0,.7),core:m("050506",.7)},
  ink:INK,col:{a:"58c02f",b:"f0463c",x:"2f8cf0",y:"f5b91f",view:"b6b7bd",menu:"b6b7bd",share:"b6b7bd"},led:1},
 dualsense:{name:"DualSense",mat:{shell:m("eceded",.50,0,.35),mid:m("131316",.42),bar:m("3a7bff",.4),pad:m("e9eaec",.46),bump:m("dcdde0",.42),trig:m("17171a",.45),well:m("0d0d0f",.4),neck:m("1c1c1f",.4),cap:m("1f2024",.74),btn:m("f3f3f5",.18,0,0,.6),home:m("0f0f12",.4),dpad:m("f3f3f5",.2,0,0,.5),core:m("050506",.7)},
  ink:{a:"kreuz",b:"kreis",x:"quadrat",y:"dreieck"},col:{a:"85878f",b:"85878f",x:"85878f",y:"85878f"},glow:"bar"},
 switch:{name:"Switch Pro Controller",mat:{grips:m("1f2023",.72,0,1),plate:m("35363b",.34,0,0,.35),bump:m("2a2b2f",.38),trig:m("1c1d20",.42),well:m("111113",.4),neck:m("1c1c1f",.4),cap:m("232428",.76),btn:m("1a1b1e",.24,0,0,.5),home:m("26272b",.4),dpad:m("1a1b1e",.28,0,0,.4),core:m("050506",.7)},
  ink:{a:"B",b:"A",x:"Y",y:"X",view:"minus",menu:"plus",home:"haus",share:"punkt"},col:{a:"d6d7dc",b:"d6d7dc",x:"d6d7dc",y:"d6d7dc",view:"d6d7dc",menu:"d6d7dc",home:"9d9ea6",share:"9d9ea6"}},
 /* Maus und Headset (geraete.py): eigene Ruhelage. Maustasten heissen a, b, x (Rad), view und menu, damit sie leuchten wie am Controller */
 mouse:{name:"PRO X Superlight",pose:{p:-1.18,w:0,r:2.45,z:12,y:-.35},mat:{core:m("060607",.6),shell:m("212124",.54,0,.25),btn:m("242428",.54,0,.25),x:m("0c0c0d",.7),view:m("1a1a1d",.45,0,0,.2),menu:m("1a1a1d",.45,0,0,.2),rim:m("c9c9ce",.4),foot:m("dcdde2",.45),lens:m("08080a",.1,0,0,.8),knob:m("2b2c31",.6)},ink:{}},
 mouseweiss:{name:"PRO X Superlight",pose:{p:-1.18,w:0,r:2.45,z:12,y:-.35},mat:{core:m("0a0a0b",.6),shell:m("e6e6e9",.52),btn:m("e9e9ec",.5),x:m("1a1a1c",.7),view:m("dcdce0",.34,0,0,.3),menu:m("dcdce0",.34,0,0,.3),rim:m("f2f2f4",.4),foot:m("f4f4f6",.45),lens:m("08080a",.1,0,0,.8),knob:m("2b2c31",.6)},ink:{}},
 headset:{name:"Arctis Nova Pro",pose:{p:.16,w:.62,z:7.5,y:.05},mat:{band:m("232326",.36,.25),liner:m("19191b",.62,0,.6),frame:m("141416",.4),strap:m("2a2b2f",.55,.2),post:m("1a1a1c",.25,.5),cup:m("1a1a1d",.42),arm:m("161618",.3,0,0,.3),plate:m("b4b6bc",.30,.9,-1),pad:m("151517",.40,0,.3),mesh:m("0b0b0c",.9),taste:m("0a0a0b",.25),led:m("7fd8ff",.4)},ink:{}},
};
/** Reihenfolge nach der Standardbelegung der Gamepad-Schnittstelle */
const IDX=["a","b","x","y","lb","rb","lt","rt","view","menu","cap0","cap1","up","down","left","right","home"];
const kind=id=>/3537/.test(id)?"gamesir":/054c/i.test(id)?"dualsense":/057e/i.test(id)?"switch":"xbox";

/** 4x4, spaltenweise */
const mul=(a,b)=>{const r=new Float32Array(16);for(let i=0;i<4;i++)for(let j=0;j<4;j++)for(let k=0;k<4;k++)r[i*4+j]+=b[i*4+k]*a[k*4+j];return r};
const tr=(x,y,z)=>new Float32Array([1,0,0,0,0,1,0,0,0,0,1,0,x,y,z,1]),sc=s=>new Float32Array([s,0,0,0,0,s,0,0,0,0,s,0,0,0,0,1]);
const rx=a=>{const c=Math.cos(a),s=Math.sin(a);return new Float32Array([1,0,0,0,0,c,s,0,0,-s,c,0,0,0,0,1])},ry=a=>{const c=Math.cos(a),s=Math.sin(a);return new Float32Array([c,0,-s,0,0,1,0,0,s,0,c,0,0,0,0,1])},rz=a=>{const c=Math.cos(a),s=Math.sin(a);return new Float32Array([c,s,0,0,-s,c,0,0,0,0,1,0,0,0,0,1])};
const at=(p,x)=>mul(mul(tr(...p),x),tr(-p[0],-p[1],-p[2])),ID=tr(0,0,0);

/** Aufdrucke in einer Textur, 4 x 4 Felder zu 256; der Schriftzug belegt die ganze letzte Zeile */
const CELL=["A","B","X","Y","M","view","menu","share","kreuz","kreis","quadrat","dreieck"],CELL2=["minus","plus","haus","punkt"];
function atlas(){
 const c=document.createElement("canvas");c.width=1024;c.height=1280;const g=c.getContext("2d");g.fillStyle="#000";g.fillRect(0,0,1024,1280);g.strokeStyle=g.fillStyle="#fff";g.lineCap=g.lineJoin="round";g.textAlign="center";g.textBaseline="middle";
 const ln=(...p)=>{g.beginPath();for(const s of p){g.moveTo(s[0],s[1]);for(let i=2;i<s.length;i+=2)g.lineTo(s[i],s[i+1])}g.stroke()};
 [...CELL,...CELL2].forEach((n,i)=>{g.save();g.translate(i%4*256+128,(i>>2)*256+128);g.lineWidth=20;
  if(n.length===1){g.font='700 190px "Segoe UI",sans-serif';g.fillText(n,0,10)}
  else if(n==="view"){g.strokeRect(-70,-60,90,72);g.fillStyle="#000";g.fillRect(-30,-22,100,82);g.strokeRect(-30,-22,100,82)}
  else if(n==="menu")ln([-68,-48,68,-48],[-68,0,68,0],[-68,48,68,48]);
  else if(n==="share")ln([-60,10,-60,58,60,58,60,10],[0,22,0,-66],[-34,-34,0,-66,34,-34]);
  else if(n==="kreuz")ln([-62,-62,62,62],[62,-62,-62,62]);else if(n==="kreis"){g.beginPath();g.arc(0,0,70,0,7);g.stroke()}
  else if(n==="quadrat")g.strokeRect(-62,-62,124,124);else if(n==="dreieck")ln([0,-76,74,54,-74,54,0,-76]);
  else if(n==="minus"){g.lineWidth=34;ln([-60,0,60,0])}else if(n==="plus"){g.lineWidth=34;ln([-60,0,60,0],[0,-60,0,60])}
  else if(n==="haus")ln([-66,0,0,-60,66,0],[-44,-8,-44,58,44,58,44,-8]);else{g.beginPath();g.arc(0,0,52,0,7);g.stroke()}
  g.restore()});
 g.font='700 150px "Segoe UI",sans-serif';g.letterSpacing="22px";g.fillText("GAMESIR",522,1160);return c}
const rect=n=>{if(n==="wort")return[0,.8,1,1];const i=[...CELL,...CELL2].indexOf(n),x=i%4/4,y=(i>>2)/5;return[x,y,x+.25,y+.2]};

/** Feder: Wert, Tempo, Ziel */
const sp=(v,k=120,c=15)=>({v,s:0,t:v,k,c});
const step=(q,h)=>{q.s+=((q.t-q.v)*q.k-q.s*q.c)*h;q.v+=q.s*h;return Math.abs(q.t-q.v)>.0004||Math.abs(q.s)>.002};

export function pad3d(cv,load){
 const gl=cv.getContext("webgl2",{alpha:true,antialias:true,premultipliedAlpha:true,powerPreference:"low-power"});if(!gl)return null;
 const pr=gl.createProgram();for(const[t,s]of[[gl.VERTEX_SHADER,VS],[gl.FRAGMENT_SHADER,FS]]){const h=gl.createShader(t);gl.shaderSource(h,s);gl.compileShader(h);if(!gl.getShaderParameter(h,gl.COMPILE_STATUS))throw Error(gl.getShaderInfoLog(h));gl.attachShader(pr,h)}
 gl.linkProgram(pr);gl.useProgram(pr);const U={};for(const n of["M","V","P","C","E","EC","R","L","D","DR","DC","G","S"])U[n]=gl.getUniformLocation(pr,n);
 gl.enable(gl.DEPTH_TEST);gl.enable(gl.CULL_FACE);
 gl.bindTexture(gl.TEXTURE_2D,gl.createTexture());gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,atlas());gl.generateMipmap(gl.TEXTURE_2D);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR_MIPMAP_LINEAR);
 const W=288,H=152,Q=Math.max(2,devicePixelRatio||1);cv.width=W*Q;cv.height=H*Q;
 // Kamera: 60 cm Abstand, 1 Einheit = 1 cm; die Groesse in px/cm regelt die Feder "z"
 const f=60,near=30,far=100,PM=new Float32Array([2*f/W,0,0,0,0,2*f/H,0,0,0,0,-(far+near)/(far-near),-1,0,0,-2*far*near/(far-near),0]);
 const models={},cur={k:null,mo:null};let dirty=true,low=false,buzz=0,sweep=9,last=0,next=null;
 const s={y:sp(-1,38,9.5),p:sp(1.9,30,8.2),w:sp(0,34,9),z:sp(6,150,17),key:sp(0,26,10),rim:sp(0,60,14),hx:sp(0,90,16),hy:sp(0,90,16),tp:sp(0,240,26),ty:sp(0,240,26),tr:sp(0,240,26)};
 const inp={ax:[0,0,0,0],b:Array(17).fill(0)},glow=IDX.map(()=>sp(0,420,34)),ax=[0,0,0,0].map(()=>sp(0,700,42));
 let rest={p:-.26,w:-.36},big=false;
 const aim=()=>{const q=LOOK[cur.k]?.pose;rest=big?q||{p:-.30,w:0}:{p:-.26,w:-.36};s.z.t=big?q?.z||11.2:6};
 async function get(k){return models[k]??=load(k).then(({head,buf})=>{
  const vao=gl.createVertexArray();gl.bindVertexArray(vao);const vb=gl.createBuffer();gl.bindBuffer(gl.ARRAY_BUFFER,vb);gl.bufferData(gl.ARRAY_BUFFER,new Uint8Array(buf,0,head.vb),gl.STATIC_DRAW);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,gl.createBuffer());gl.bufferData(gl.ELEMENT_ARRAY_BUFFER,new Uint8Array(buf,head.vb),gl.STATIC_DRAW);for(let i=0;i<3;i++)gl.enableVertexAttribArray(i);
  return{vao,vb,parts:head.parts}})}
 const mat=(k,n)=>{const t=LOOK[k].mat;return t[n]||t[{lb:"bump",rb:"bump",lt:"trig",rt:"trig",up:"dpad",down:"dpad",left:"dpad",right:"dpad",m:"btn"}[n]||n.replace(/\d$/,"")]||t.btn};
 function draw(now){
  gl.viewport(0,0,cv.width,cv.height);gl.clearColor(0,0,0,0);gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);if(!cur.mo)return;
  const k=cur.k,L=LOOK[k],Z=s.z.v*(1-.3*Math.min(1,Math.abs(s.tr.v)/.6)),j=buzz>now?1:0,sx=j*Math.sin(now*.31)*.10,ro=j*Math.sin(now*.37)*.012;
  // Normalen brauchen eine reine Drehung: Massstab steckt deshalb in der Projektion
  const X=mul(tr(0,0,-60),mul(tr(sx,s.y.v*13+.35+(L.pose?.y||0)-2.2*Math.max(-.5,Math.min(.3,s.p.v)),0),mul(ry(s.w.v+s.ty.v+s.hx.v+(ax[0].v+ax[2].v)*.05),mul(rx(s.p.v+s.tp.v+s.hy.v+(ax[1].v+ax[3].v)*.04),rz(ro+s.tr.v+(L.pose?.r||0))))));
  const PZ=PM.slice();PZ[0]*=Z;PZ[5]*=Z;gl.uniformMatrix4fv(U.P,false,PZ);gl.uniformMatrix4fv(U.V,false,X);
  gl.uniform4f(U.L,s.key.v,s.rim.v,sweep,.35+.65*s.key.v);gl.uniform1f(U.S,Math.max(0,1-Math.abs(sweep)/1.5));
  gl.uniform3fv(U.EC,[.02,.23,1]);gl.bindVertexArray(cur.mo.vao);gl.bindBuffer(gl.ARRAY_BUFFER,cur.mo.vb);
  const by=Object.fromEntries(cur.mo.parts.map(p=>[p.n,p])),dx=glow[15].v-glow[14].v,dy=glow[12].v-glow[13].v,dl=Math.min(1,Math.hypot(dx,dy));
  const hot=IDX.map((n,i)=>({p:by[n]?.p||(i>11&&i<16&&by.dpad?[by.dpad.p[0]+[0,0,-.8,.8][i-12],by.dpad.p[1]+[.8,-.8,0,0][i-12]]:null),g:glow[i].v*(i===6||i===7?.3:1)})).filter(h=>h.p&&h.g>.01).sort((a,b)=>b.g-a.g).slice(0,6);
  const G=new Float32Array(24);hot.forEach((h,i)=>G.set([h.p[0],h.p[1],h.g*1.1,1.5],i*4));if(L.glow)G.set([0,2.9,.10*s.key.v,12],20);gl.uniform4fv(U.G,G);
  for(const p of cur.mo.parts){
   const n=p.n,t=mat(k,n),i=IDX.indexOf(n);let M=ID,e=[0,0,0],c=null;const g=i>=0?Math.min(1,Math.max(0,glow[i].v)):0;
   if(/^(cap|neck)/.test(n)){const a=+n.slice(-1);M=mul(tr(0,0,-.12*glow[10+a].v),at(p.p,mul(ry(ax[a*2].v*.42),rx(ax[a*2+1].v*.42))));if(n[0]==="c")e[2]=g}
   else if(/^well/.test(n)){const a=+n.slice(-1),q=by["cap"+a].p,l=Math.hypot(ax[a*2].v,ax[a*2+1].v);c=q;e=[ax[a*2].v+1e-3,-ax[a*2+1].v,Math.max(0,l-.12)*1.2]}
   else if(n==="lt"||n==="rt"){M=at(p.p,rx(-.07*g));e[2]=g*.95}else if(n==="lb"||n==="rb"){M=tr(0,-.05*g,-.03*g);e[2]=g}
   else if(n==="dpad"){M=at(p.p,mul(ry(dx*.07),rx(-dy*.07)));c=p.p;if(dl>.02)e=[dx,dy,dl]}
   else if(i>=0){M=tr(0,0,-.10*g);e[2]=g}
   if(n===L.glow)e[2]=.9*s.key.v;
   let col=t.c,led=n==="home"&&L.led;
   gl.uniform3fv(U.C,col);gl.uniform4fv(U.R,t.r);gl.uniform3fv(U.E,e);gl.uniformMatrix4fv(U.M,false,M);
   const ink=L.inks?.[n]||L.ink[n];
   if(c)gl.uniform4f(U.D,c[0],c[1],0,0);
   else if(led){gl.uniform4f(U.D,p.p[0],p.p[1],.62,.62);gl.uniform4fv(U.DR,rect("kreis"));const h=low?hex("ff453a"):k==="xbox"?hex("26272b"):[1.5,1.55,1.7];gl.uniform4f(U.DC,...h.map(x=>x*(low?1.6:1)*(k==="xbox"&&!low?1:s.key.v)),1)}
   else if(ink==="wort"){gl.uniform4f(U.D,0,-2.2,1.15,.29);gl.uniform4fv(U.DR,rect(ink));gl.uniform4f(U.DC,...hex("7f828c"),.9)}
   else if(ink){const w=/^[abxy]$/.test(n)?.40:n==="home"?.24:.25;gl.uniform4f(U.D,p.p[0],p.p[1],w,w);gl.uniform4fv(U.DR,rect(ink));gl.uniform4f(U.DC,...(g>.4?[1,1,1]:hex(L.col[n]||"888888")),1)}
   else gl.uniform4f(U.D,0,0,0,0);
   const o=p.v*12;gl.vertexAttribPointer(0,3,gl.SHORT,true,12,o);gl.vertexAttribPointer(1,1,gl.UNSIGNED_BYTE,true,12,o+6);gl.vertexAttribPointer(2,3,gl.BYTE,true,12,o+8);
   gl.drawElements(gl.TRIANGLES,p.c,gl.UNSIGNED_SHORT,p.i*2);
  }}
 const still=matchMedia("(prefers-reduced-motion:reduce)");
 /** Kommt liegend von unten, zeigt erst die Schultertasten und richtet sich dann auf. Kantenlicht zuerst, dann das Hauptlicht, zuletzt ein Lichtstreif */
 function rise(there){aim();s.z.v=s.z.t;Object.assign(s.y,{v:-.85,s:0,t:0});Object.assign(s.p,{v:1.75,s:0,t:rest.p});Object.assign(s.w,{v:rest.w+.5,s:0,t:rest.w});Object.assign(s.key,{v:0,s:0,t:0});Object.assign(s.rim,{v:0,s:0,t:1});last=t0=performance.now();sweep=9;
  if(still.matches){for(const n of["y","p","w"])s[n].v=s[n].t;s.key.v=s.key.t=s.rim.v=1}dirty=true;
  // steht schon (das Bild aus dem Kreis ist gerade hier gelandet): keine Vorstellung, kein Lichtstreif
  if(there){for(const n of["y","p","w"])s[n].v=s[n].t;s.key.v=s.key.t=s.rim.v=1;t0-=2700}}
 let t0=-1e9,gone=0;
 const api={
  async show(k,there){next=k;const mo=await get(k);if(next!==k)return;if(cur.mo&&cur.k!==k&&s.y.v>-.4&&!still.matches){s.y.t=-1;s.p.t=1.2;s.key.t=.1;gone=performance.now()+300;api._n=()=>{cur.k=k;cur.mo=mo;rise()}}else{cur.k=k;cur.mo=mo;rise(there)}},
  hide(){cur.mo=null;gone=0;dirty=true},
  big(on){big=on;aim();if(performance.now()-t0>0&&!gone&&s.y.t===0){s.p.t=rest.p;s.w.t=rest.w}},
  /** Lage des echten Controllers gegen die Ruhelage, in Bogenmass: vor/zurueck, drehen, kippen */
  tilt(p,y,r){const l=(v,m)=>Math.max(-m,Math.min(m,v||0));s.tp.t=l(p,.6);s.ty.t=l(y,.7);s.tr.t=l(r,.6)},
  hover(x,y){s.hx.t=x*.30;s.hy.t=y*.22},low(v){low=v;dirty=true},buzz(ms){buzz=performance.now()+ms},
  input(a,b){const lr=Math.max(+b[6]||0,+b[7]||0);if(cur.mo&&!gone&&performance.now()-t0>1500)s.p.t=rest.p+.5*Math.min(1,lr*1.6);for(let i=0;i<4;i++)ax[i].t=a[i]||0;for(let i=0;i<17;i++)glow[i].t=+b[i]||0},
  frames:0,
  frame(now){
   const dt=Math.min(1,(now-last)/1000||0),m=Math.ceil(dt/.008);last=now;let mv=dirty||buzz>now;dirty=false;
   if(gone&&now>gone){gone=0;api._n()}
   const age=now-t0;if(age>380&&!gone)s.key.t=1;if(age<2600&&!still.matches){sweep=age>800?-1.5+3*(age-800)/900:9;if(sweep>1.5)sweep=9;mv=true}else if(sweep!==9){sweep=9;mv=true}
   for(let i=0,h=dt/m;i<m;i++){for(const q in s)mv=step(s[q],h)||mv;for(const q of glow)mv=step(q,h)||mv;for(const q of ax)mv=step(q,h)||mv}
   if(mv){draw(now);api.frames++}return mv}};
 return api}
export{LOOK,kind};
