// Every shader the map draws with, as WebGL2 (GLSL ES 3.00) source.
const HEAD = `#version 300 es
precision highp float; precision highp int; precision highp sampler2D;
`
// World constants, shared samplers and the sky, used by everything that is lit.
export const COMMON =
  HEAD +
  `
uniform sampler2D uH;      // height, world units, r32f with its own mip chain (nearest)
uniform vec4 uWorld;       // x0, z0, size, texels
uniform vec3 uEye; uniform float uTime;
uniform vec3 uSunDir, uSunCol, uZenith, uHorizon, uGlow, uAmb; uniform float uNight, uHaze;
vec2 toUV(vec2 p){ return (p-uWorld.xy)/uWorld.z; }
float hTexel(ivec2 q,int l){ ivec2 s=textureSize(uH,l); return texelFetch(uH,clamp(q,ivec2(0),s-1),l).r; }
float hAt(vec2 uv,int l){ vec2 s=vec2(textureSize(uH,l)), t=uv*s-.5; vec2 f=fract(t); ivec2 q=ivec2(floor(t));
  return mix(mix(hTexel(q,l),hTexel(q+ivec2(1,0),l),f.x),mix(hTexel(q+ivec2(0,1),l),hTexel(q+ivec2(1,1),l),f.x),f.y); }
float h21(vec2 p){ p=fract(p*vec2(123.34,345.45)); p+=dot(p,p+34.345); return fract(p.x*p.y); }
/* Sky radiance: a zenith to horizon gradient, warmed toward the sun. */
vec3 sky(vec3 d){
  float y=max(d.y,0.), s=max(dot(d,uSunDir),0.);
  vec3 c=mix(uHorizon,uZenith,1.-exp(-y*3.2));
  c+=uGlow*(pow(s,5.)*.35+pow(s,48.)*.6)*exp(-y*2.2);
  return c; }
/* Aerial perspective: light lost to, and gained from, the air on the way to the eye. */
vec3 haze(vec3 c,vec3 p){
  vec3 v=p-uEye; float d=length(v); vec3 r=v/d;
  float thin=exp(-max(uEye.y,0.)*.012), a=1.-exp(-pow(d*uHaze,1.35)*mix(1.,thin,.86));
  vec3 air=sky(normalize(vec3(r.x,max(r.y,0.)+.035,r.z)));
  return mix(c*exp(-a*vec3(.05,.12,.28)),air,a); }
`
export const QUAD_VS =
  HEAD + `out vec2 vUV; void main(){ vec2 p=vec2((gl_VertexID<<1)&2,gl_VertexID&2); vUV=p; gl_Position=vec4(p*2.-1.,1.,1.); }`

/** Baked once: normal (rg), river (b) and slope (a). */
export const NORMAL_FS =
  COMMON +
  `
uniform sampler2D uRiver; in vec2 vUV; out vec4 o;
void main(){ ivec2 q=ivec2(gl_FragCoord.xy); float e=uWorld.z/uWorld.w;
  float a=hTexel(q+ivec2(-1,-1),0),b=hTexel(q+ivec2(0,-1),0),c=hTexel(q+ivec2(1,-1),0),d=hTexel(q+ivec2(-1,0),0),f=hTexel(q+ivec2(1,0),0),g=hTexel(q+ivec2(-1,1),0),h=hTexel(q+ivec2(0,1),0),i=hTexel(q+ivec2(1,1),0);
  vec2 s=vec2(c+2.*f+i-a-2.*d-g,g+2.*h+i-a-2.*b-c)/(8.*e); vec3 n=normalize(vec3(-s.x,1.,-s.y));
  o=vec4(n.xz*.5+.5,texelFetch(uRiver,q,0).r,1.-n.y); }`

/** Baked once: how much sky each place can see, from its horizon in twelve directions. */
export const AO_FS =
  COMMON +
  `
in vec2 vUV; out vec4 o;
void main(){ vec2 p=vUV*uWorld.z; float h0=max(hAt(vUV,1),0.), v=0.; float j=h21(gl_FragCoord.xy);
  for(int k=0;k<12;k++){ float a=(float(k)+j)*.5236; vec2 d=vec2(cos(a),sin(a)); float m=0.,t=.18;
    for(int i=0;i<11;i++){ int l=i<3?0:i<6?1:i<9?2:3; m=max(m,(max(hAt((p+d*t)/uWorld.z,l),0.)-h0)/t); t*=1.48; }
    v+=1.-m/sqrt(1.+m*m); }
  o=vec4(v/12.,0.,0.,1.); }`

/** Rebaked as the sun moves: soft shadow by marching the height field toward the light. */
export const SHADOW_FS =
  COMMON +
  `
uniform vec3 uLight; in vec2 vUV; out vec4 o;
void main(){ vec2 p=vUV*uWorld.z; float h=max(hAt(vUV,0),0.)+.012; vec2 d=normalize(uLight.xz+1e-5); float s=max(uLight.y,.01)/max(length(uLight.xz),.02);
  float t=.12,m=1.;
  for(int i=0;i<44;i++){ float y=h+s*t; if(y>6.) break; int l=t<1.5?0:t<5.?1:2; float c=y-max(hAt((p+d*t)/uWorld.z,l),0.); m=min(m,c*9./t+.5); if(m<0.) break; t+=max(.09,min(t*.13,.9)); }
  m=clamp(m,0.,1.); o=vec4(m*m*(3.-2.*m),0.,0.,1.); }`

export const TERRAIN_VS =
  COMMON +
  `
layout(location=0) in vec2 aG; layout(location=1) in vec4 aN; // node: x, z, size, level
uniform mat4 uVP; uniform vec2 uLod; // split factor, finest level
out vec3 vP;
void main(){ float n=32.; vec2 w=aN.xy+aG/n*aN.z; float d=distance(uEye,vec3(w.x,0.,w.y));
  float k=clamp((d/(uLod.x*aN.z*2.)-.72)/.24,0.,1.); vec2 g=aG-fract(aG*.5)*2.*k; w=aN.xy+g/n*aN.z;
  float l=max(uLod.y-aN.w-1.,0.); int i=int(l); vec2 uv=toUV(w);
  float h=mix(hAt(uv,i),hAt(uv,i+1),aN.w>=uLod.y?0.:k);
  vP=vec3(w.x,h,w.y); gl_Position=uVP*vec4(vP,1.); }`

/** What anything lit on the land reads: sun, shadow, sky, firelight, clouds and mist. */
export const LIT = `
uniform sampler2D uN,uAO,uSh,uC1,uC2,uNo,uNg,uLit; uniform float uLens;
uniform vec3 uLight; uniform float uPix; uniform int uOct;
/* Cloud shadow and mist drift on the same slow wind. */
float cloudShade(vec2 p){ vec2 w=uTime*vec2(.05,.022); float a=texture(uNo,(p+w*6.)*.0062).r, b=texture(uNo,(p*1.7-w*3.)*.0118+.37).g; return 1.-.55*smoothstep(.5,.78,a*.68+b*.36); }
float mist(vec3 p,vec2 uv){ float m=texture(uC2,uv).b; if(m<.004) return 0.; vec2 w=uTime*vec2(.035,.015);
  float n=texture(uNo,(p.xz+w*2.)*.031).r*.65+texture(uNo,(p.xz-w)*.083+.5).g*.35; return clamp(m*smoothstep(.40,.78,n+.02)*exp(-max(p.y-.12,0.)*2.6),0.,.62); }
`
const GULLY = `
/* Fine drainage the height map is too coarse to hold: stripes that run down the slope, folded into each other octave by octave.
   After the directional erosion noise of Rune Skovbo Johansen and Clay John. Returns height and its two slopes. */
vec3 gully(vec2 p,vec2 dir){ vec2 ip=floor(p),fp=fract(p); vec3 v=vec3(0.); float wt=0.;
  for(int j=-1;j<=1;j++) for(int i=-1;i<=1;i++){ vec2 o=vec2(i,j),c=ip-o; vec2 q=fp+o-vec2(h21(c),h21(c+17.3))*.5-.25; float w=exp(-dot(q,q)*2.6),m=dot(q,dir)*6.2832; wt+=w; v+=vec3(cos(m),-sin(m)*dir)*w; }
  return v/wt; }
vec3 carve(vec2 p,vec2 s,float px){ vec2 d=vec2(-s.y,s.x)*1.15; float l=length(d); d*=min(1.,1.35/max(l,1e-4)); vec3 e=vec3(0.); float a=.8,f=1.1;
  for(int k=0;k<uOct;k++){ float fade=1.-smoothstep(.20,.5,px*f); if(fade<=0.) break; vec3 g=gully(p*f,d+vec2(-e.z,e.y)*.42)*a*fade; e+=vec3(g.x,g.yz*1.0); a*=.60; f*=2.03; }
  return e; }
`
export const TERRAIN_FS =
  COMMON +
  LIT +
  GULLY +
  `
in vec3 vP; out vec4 o;
void main(){
  if(vP.y<-.25){ o=vec4(0.); return; } // the sea covers it. A discard would cost a phone its test for hidden ground
  vec2 uv=toUV(vP.xz); vec4 nt=texture(uN,uv), n0=texture(uNo,vP.xz*.021), n1=texture(uNo,vP.xz*.11+.3), n2=texture(uNo,vP.xz*.47);
  // covers bleed into each other along wandering edges, never along a straight one
  vec4 c1=texture(uC1,uv+((n0.gr-.5)*5.+(n1.rg-.5)*2.2)/uWorld.z); vec3 c2=texture(uC2,uv).rgb;
  vec2 nxz=nt.xy*2.-1.; float h=vP.y; vec3 N=normalize(vec3(nxz.x,sqrt(max(0.,1.-dot(nxz,nxz))),nxz.y));
  float slope=nt.a, dist=distance(uEye,vP), px=dist*uPix;
  float link=c1.r, stray=c1.g, fresh=c1.b, tone=c1.a, fine=c2.r-.5, wide=c2.g-.5, mott=n0.r*.5+n1.g*.3+n2.r*.2;
  // grain at the size of a few pixels, whatever the distance: crowns, scree and tussocks never blur and never shimmer
  float l=log2(clamp(1./(px*105.),.02,1.7)), f0=exp2(floor(l)); l=fract(l); mat2 turn=mat2(.8,.6,-.6,.8); vec2 q0=vP.xz*f0, q1=turn*vP.xz*f0*2.;
  vec4 gv=mix(texture(uNo,q0),texture(uNo,q1),l), g1=texture(uNg,q1), gg=mix(texture(uNg,q0),vec4(g1.rg*turn,g1.ba*turn)+vec4(.5-(vec2(.5)*turn),.5-(vec2(.5)*turn)),l)-.5;
  // on a cliff the grain is laid on its face, or it would smear downhill
  float face=smoothstep(.42,.62,length(nxz)); if(face>0.){ vec2 sd=abs(nxz.x)>abs(nxz.y)?vP.zy:vP.xy; sd.y*=.72; vec2 s0=sd*f0, s1=turn*sd*f0*2.; vec4 fv=mix(texture(uNo,s0),texture(uNo,s1),l), h1=texture(uNg,s1), fg=mix(texture(uNg,s0),vec4(h1.rg*turn,h1.ba*turn)+vec4(.5-(vec2(.5)*turn),.5-(vec2(.5)*turn)),l)-.5;
    n2=mix(n2,texture(uNo,sd*.47),face); gv=mix(gv,fv,face); gg=mix(gg,fg,face); }
  // gullies below what the height map can hold
  vec2 grad=-nxz/max(N.y,.2); float steep=smoothstep(.10,.75,length(grad)); vec3 er=steep>0.?carve(vP.xz,grad,px)*steep:vec3(0.); float ridge=er.x;
  // ground: quiet land is gold, freshly worked land is green
  float lush=smoothstep(.03,.42,fresh+(mott-.5)*.34+max(-wide,0.)*.35);
  vec3 dry=mix(vec3(.300,.215,.088),vec3(.205,.165,.074),n1.r), wet=mix(vec3(.050,.098,.024),vec3(.092,.138,.034),n1.g);
  dry=mix(dry,mix(vec3(.225,.205,.135),vec3(.150,.150,.088),n1.r),tone); wet=mix(wet,mix(vec3(.052,.092,.044),vec3(.098,.128,.062),n1.g),tone*.7); // each country's own earth, gold to sage
  vec3 alb=mix(dry,wet,lush); alb=mix(alb,alb*vec3(1.22,1.10,.92),smoothstep(.5,.75,n2.r)*.6); alb*=.70+.30*n2.g+.32*gv.a;
  // stray notes: bare, banded badland
  float bad=smoothstep(.42,.80,stray+(mott-.5)*.75); float band=.5+.5*sin(h*30.+n0.g*9.+n1.r*3.);
  vec3 bl=mix(vec3(.40,.205,.110),vec3(.52,.375,.24),smoothstep(.25,.75,band)); bl=mix(mix(vec3(.43,.255,.140),vec3(.36,.225,.135),n1.g),bl,smoothstep(.04,.22,slope)); bl=mix(bl,vec3(.33,.125,.075),smoothstep(.72,.95,band)*.45*smoothstep(.06,.25,slope));
  alb=mix(alb,bl*(.68+.35*n2.r+.25*gv.a),bad*.88);
  // cited notes: forest, thinning with height and on cliffs, its edge broken up tree by tree
  float dn0=link*.95+(n0.r-.5)*.8+(n1.r-.5)*.55+(n2.r-.5)*.40+(gv.b-.45)*.34+max(-wide,0.)*.5-bad*.4;
  float wood=smoothstep(.40,.56,dn0)*(1.-smoothstep(2.0,3.0,h+(n1.r-.5)*.8+(gv.b-.5)*.5))*(1.-smoothstep(.26,.42,slope+(gv.b-.5)*.10))*smoothstep(.05,.16,h);
  vec3 tree=mix(vec3(.046,.050,.018),vec3(.017,.043,.016),lush); tree=mix(tree,mix(vec3(.10,.070,.018),vec3(.034,.062,.016),lush),smoothstep(.45,.8,n2.g)*.7); tree*=.75+.5*n1.g;
  float crown=smoothstep(.15,1.,gv.b); alb=mix(alb,tree*(.35+1.25*crown),wood);
  // rock where it is steep
  float rock=smoothstep(.17,.36,slope+(n2.r-.5)*.14+(gv.a-.5)*.10-ridge*.03+max(h-2.4,0.)*.05); float st=texture(uNo,vec2(h*.55+n1.r*.22,(vP.x+vP.z)*.05)).r;
  vec3 rk=mix(vec3(.098,.090,.086),vec3(.265,.240,.215),st*.55+n2.g*.30+gv.a*.25); rk=mix(rk,bl*.8,bad*.55); alb=mix(alb,rk*(.78+.44*gv.a),rock);
  alb*=mix(1.,.78+.36*ridge,steep*.75);
  // relief of the ground cover itself
  vec2 g=(texture(uNg,vP.xz*.47).rg-.5)*.7+gg.rg*mix(.55,1.25,rock);
  vec2 dn=mix(g,gg.ba*1.9,wood); float riv=smoothstep(.30,.52,nt.b+(n2.r-.5)*.10);
  float sand=(1.-smoothstep(.045,.11,h+(n2.r-.5)*.08+(n1.r-.5)*.12))*(1.-smoothstep(.06,.2,slope))*.85;
  N=normalize(N-vec3(dn.x,0.,dn.y)*.55*(1.-riv)*(1.-sand*.7)+vec3(-er.y,0.,-er.z)*.32*(1.-riv)*(1.-wood*.45));
  // snow settles where the citations pile highest: on ledges and in gullies, never on the faces
  float snow=smoothstep(2.05,2.85,h+(n1.r-.5)*.9+max(wide,0.)*.5-max(ridge,0.)*.25)*smoothstep(.54,.74,N.y+(gv.a-.5)*.12); alb=mix(alb,vec3(.66,.70,.77),snow); riv*=1.-snow;
  N=normalize(mix(N,vec3(nxz.x,N.y,nxz.y),snow*.45));
  // shore and rivers
  alb=mix(alb,vec3(.44,.365,.255)*(.8+.35*gv.a),sand); alb*=mix(.6,1.,smoothstep(.0,.05,h)); alb=mix(alb,alb*vec3(.55,.75,.5),smoothstep(.05,.35,nt.b)*(1.-riv));
  // light
  float ao=texture(uAO,uv).r; ao=mix(ao,1.,.12)*(1.+fine*.9+wide*.35); ao=clamp(ao,.06,1.15);
  float cl=cloudShade(vP.xz), sh=texture(uSh,uv).r*cl, nl=max(dot(N,uLight),0.); nl=mix(nl,nl*.8+.12,wood*.6);
  vec3 V=normalize(uEye-vP);
  vec3 amb=mix(uHorizon*.55+uAmb*.35,uAmb,N.y*.5+.5)*ao*ao*1.05;
  vec3 bounce=uSunCol*vec3(.30,.22,.13)*max(dot(N,normalize(vec3(-uLight.x,.35,-uLight.z))),0.)*.16*ao;
  vec3 c=alb*(uSunCol*nl*sh+amb+bounce);
  c+=tree*uSunCol*wood*pow(max(dot(-V,uLight),0.),3.)*sh*.9; // light through the canopy
  c+=uSunCol*sh*snow*pow(max(dot(N,normalize(uLight+V)),0.),40.)*.12;
  if(riv>.01){ vec3 rn=normalize(vec3((texture(uNg,vP.xz*1.1+uTime*.03).rg-.5)*.5,1.).xzy); float f=.03+.97*pow(1.-max(dot(rn,V),0.),5.); vec3 rr=reflect(-V,rn);
    vec3 w=vec3(.010,.050,.060)*(uAmb+uSunCol*.35*sh)*2.+sky(vec3(rr.x,abs(rr.y),rr.z))*(f*.9+.10)+uSunCol*sh*pow(max(dot(rn,normalize(uLight+V)),0.),220.)*3.; c=mix(c,w,riv*.92); }
  // firelight thrown on the ground by threads that are lit
  vec4 lt=texture(uLit,uv); c+=(alb*.9+.035)*lt.rgb*lt.rgb*mix(2.2,9.,uNight)*(.55+.45*N.y);
  if(uLens>.001){ float g=dot(c,vec3(.3,.55,.15)); vec3 q=mix(vec3(g)*.42*vec3(.8,.95,1.15),vec3(1.25,.34,.08)*(g*1.5+.05),smoothstep(.35,.8,stray)); c=mix(c,q,uLens); }
  float mi=mist(vP,uv); vec3 mc=(uAmb*1.15+uSunCol*.30*cl); c=mix(c,mc,mi);
  o=vec4(haze(c,vP),1.); }`

/** The sea's hole in the standing half: nothing in its colour, its surface in the depth. */
export const SEA_VS =
  COMMON +
  `uniform mat4 uVP;
void main(){ vec2 p=vec2((gl_VertexID<<1)&2,gl_VertexID&2)*2.-1.; gl_Position=uVP*vec4(uEye.x+p.x*6000.,0.,uEye.z+p.y*6000.,1.); }`
export const SEA_FS = HEAD + `out vec4 o; void main(){ o=vec4(0.); }`
/** The standing half with the sea poured into its hole. */
export const WATER_FS =
  COMMON +
  LIT +
  `
uniform sampler2D uStill; uniform vec3 uRx,uRy,uRz; in vec2 vUV; out vec4 o;
vec4 water(vec3 vP){ vec2 uv=toUV(vP.xz), ed=min(uv,1.-uv); float in1=smoothstep(0.,.04,min(ed.x,ed.y));
  float dep=mix(5.,max(-hAt(clamp(uv,0.,1.),0),0.),in1); vec3 V=uEye-vP; float dist=length(V); V/=dist;
  float t=uTime; vec2 p=vP.xz;
  mat2 ro=mat2(.8,.6,-.6,.8); float fd=1./(1.+dist*.012); vec2 g=(texture(uNg,ro*p*.041+t*vec2(.0021,.0013)).rg-.5)*.9*fd+(texture(uNg,p*.13-t*vec2(.0046,-.0030)).rg-.5)*.8*fd+(texture(uNg,p*.52+t*vec2(.011,.017)).rg-.5)*.75+(texture(uNg,p*1.7-t*vec2(.03,.021)).rg-.5)*.5;
  float calm=mix(.45,1.,smoothstep(.0,1.6,dep)); vec3 N=normalize(vec3(-g.x*.34*calm,1.,-g.y*.34*calm));
  float sh=mix(1.,texture(uSh,clamp(uv,0.,1.)).r,in1)*cloudShade(p);
  // depth colour: pale sand through turquoise into indigo
  float path=dep*(1.+.6/max(V.y,.25)); vec3 T=exp(-path*vec3(1.9,.62,.42)); vec4 no=mix(texture(uNo,p*.09),texture(uNo,ro*p*.0213),.55);
  vec3 bed=mix(vec3(.46,.40,.28),vec3(.07,.13,.10),smoothstep(.42,.66,no.r)*smoothstep(.12,.55,dep));
  float ca=pow(1.-abs(texture(uNo,p*.42+g*.05+t*.008).g*2.-1.),5.)*exp(-dep*1.4);
  vec3 light=uSunCol*max(uLight.y,.05)*sh+uAmb; vec3 deep=mix(vec3(.004,.034,.074),vec3(.006,.052,.088),smoothstep(.35,.7,no.g));
  vec3 c=(bed*T*(1.+ca*1.3*sh)+deep*(1.-T)+vec3(.0,.050,.052)*(1.-T.r)*T.g)*light;
  float f=.02+.98*pow(1.-max(dot(N,V),0.),5.); vec3 R=reflect(-V,N); R.y=abs(R.y)+.02; R=normalize(R); vec3 rf=sky(R);
  c=mix(c,rf*vec3(.72,.88,1.),clamp(f,0.,.62));
  vec3 H=normalize(uLight+V); float rough=mix(.05,.16,smoothstep(20.,260.,dist)); float a2=rough*rough, nh=max(dot(N,H),0.), dd=nh*nh*(a2-1.)+1.;
  c+=uSunCol*sh*min(a2/(3.14*dd*dd),40.)*.055*(f*6.+.35);
  // foam: a lip at the shore and slow sets rolling in
  float fn=texture(uNo,p*.6+g*.1).r*.6+texture(uNo,p*2.1).g*.4, near=1.-smoothstep(300.*0.+25.,120.,dist);
  float set=sin(dep*13.+t*.85+texture(uNo,p*.05).r*7.); float lip=1.-smoothstep(.0,.085,dep), roll=smoothstep(.80,1.,set)*(1.-smoothstep(.1,.62,dep));
  float foam=clamp(lip*smoothstep(.25,.6,fn+.18)+roll*smoothstep(.42,.72,fn)*.8,0.,1.)*in1*mix(.55,1.,near); c=mix(c,(uSunCol*max(uLight.y,.1)*sh+uAmb)*.78,foam*.85);
  vec3 lt=texture(uLit,clamp(uv,0.,1.)).rgb; c+=lt*lt*in1*mix(.25,1.2,uNight)*(.35+f*3.);
  if(uLens>.001) c=mix(c,vec3(dot(c,vec3(.3,.55,.15)))*vec3(.45,.6,.85),uLens*.7);
  float mi=mist(vec3(vP.x,.0,vP.z),clamp(uv,0.,1.))*in1; c=mix(c,uAmb*1.15+uSunCol*.30,mi);
  c=haze(c,vP); vec3 fr=normalize(vP-uEye); vec3 air=sky(normalize(vec3(fr.x,.035,fr.z))); float edge=smoothstep(700.,1700.,dist); return vec4(edge>=1.||!(c.r>=0.&&c.r<1e4)?air:mix(c,air,edge),1.); }
void main(){ vec4 s=texture(uStill,vUV); vec3 c=s.rgb;
  if(s.a<.996){ vec2 q=vUV*2.-1.; vec3 d=uRx*q.x+uRy*q.y+uRz; d.y=min(d.y,-1e-4); c+=water(uEye-d*(uEye.y/d.y)).rgb*(1.-s.a); }
  o=vec4(c,1.); }`

export const SKY_FS =
  COMMON +
  `
uniform sampler2D uNo; uniform vec3 uRx,uRy,uRz; in vec2 vUV; out vec4 o;
void main(){ vec2 q=vUV*2.-1.; vec3 d=normalize(uRx*q.x+uRy*q.y+uRz); vec3 c=mix(sky(normalize(vec3(d.x,.035,d.z))),sky(d),smoothstep(.0,.07,d.y)); float s=dot(d,uSunDir);
  c+=uSunCol*smoothstep(.99985,.99995,s)*18.*step(0.,uSunDir.y+.03);
  if(d.y>0.){ vec2 w=d.xz/(d.y+.12); float a=texture(uNo,w*.035+uTime*.0004).r*.6+texture(uNo,w*vec2(.05,.13)+.4).g*.4; float k=smoothstep(.5,.82,a)*smoothstep(.02,.28,d.y); c=mix(c,uAmb*.9+uSunCol*.28*pow(max(s,0.),2.)+uHorizon*.35,k*.5);
    vec2 g=d.xz/(1.+d.y)*190.; vec2 id=floor(g); float r=h21(id); vec2 f=fract(g)-.5-(vec2(h21(id+7.),h21(id+3.))-.5)*.6; c+=uNight*step(.955,r)*smoothstep(.13,.0,length(f))*(r-.95)*26.*(1.-k)*smoothstep(.0,.2,d.y); }
  o=vec4(c,1.); }`

/** Threads that are lit. Ember: running. Beam: needs you. Star: waiting for review. */
export const LIGHT_VS =
  COMMON +
  `
layout(location=0) in vec4 aP; layout(location=1) in vec4 aK; // xyz, seed · kind, size, dim, selected
uniform mat4 uVP; uniform vec3 uRight,uUp; uniform vec2 uPx; // world units per pixel at distance 1, screen height
out vec2 vQ; flat out vec4 vK; out float vF;
void main(){ vec2 q=vec2(gl_VertexID&1,(gl_VertexID>>1)&1)*2.-1.; vec3 b=aP.xyz+vec3(0.,.10,0.); float d=distance(uEye,b); float px=uPx.x*d;
  vec3 p; bool beam=aK.x==1.&&gl_InstanceID>=0&&aK.y<0.;
  if(beam){ float w=max(.55,px*13.), t=max(13.,px*230.); vec3 s=normalize(cross(vec3(0.,1.,0.),uEye-b)); p=b+s*q.x*w+vec3(0.,(q.y*.5+.5)*t,0.); }
  else { float r=max(abs(aK.y),px*(aK.x==1.?30.:aK.x==0.?19.:15.)); p=b+uRight*q.x*r+uUp*q.y*r+normalize(uEye-b)*min(r*.6,d*.3); }
  vQ=q; vK=vec4(beam?3.:aK.x,aP.w,aK.z,aK.w); vF=d; gl_Position=uVP*vec4(p,1.); }`
export const LIGHT_FS =
  COMMON +
  `
in vec2 vQ; flat in vec4 vK; in float vF; out vec4 o;
void main(){ float r=length(vQ); vec3 c; float a; float day=mix(.62,1.,uNight);
  if(vK.x==3.){ float y=vQ.y*.5+.5, x=abs(vQ.x); a=(exp(-x*x*90.)*1.5+exp(-x*x*9.)*.26)*pow(max(1.-y,0.),1.5)*(.82+.18*sin(uTime*1.7+vK.y*6.)); c=mix(vec3(1.,.30,.42),vec3(1.,.55,.5),exp(-x*x*70.)); a*=1.15; }
  else { if(r>1.) discard; float core=exp(-r*r*60.), halo=exp(-r*r*7.)*(1.-r*r);
    if(vK.x==0.){ float b=.72+.28*sin(uTime*2.3+vK.y*40.)*sin(uTime*1.3+vK.y*17.); a=core*2.6+halo*.55*b; c=mix(vec3(1.,.42,.08),vec3(1.,.82,.45),core); }
    else if(vK.x==1.){ float w=fract(uTime*.33+vK.y), ring=exp(-pow((r-w)*22.,2.))*(1.-w)*.9; a=core*3.4+halo*.7+ring; c=mix(vec3(1.,.24,.36),vec3(1.,.80,.74),core); }
    else { float ray=exp(-abs(vQ.x)*26.)*exp(-abs(vQ.y)*4.)+exp(-abs(vQ.y)*26.)*exp(-abs(vQ.x)*4.); a=core*2.+halo*.28+ray*.42*(1.-r); c=mix(vec3(.50,.72,1.),vec3(.95,.98,1.),core); }
    if(vK.w>.5) a+=exp(-pow((r-.82)*26.,2.))*1.4; }
  o=vec4(c*a*vK.z*day*1.5,0.); }`

/** Citations between islands, as currents of light over the sea. */
export const LINK_VS =
  COMMON +
  `
layout(location=0) in vec4 aP; layout(location=1) in vec3 aQ; // xz, normal · along, weight, height
uniform mat4 uVP; uniform vec2 uPx; out vec3 vL; out vec3 vP;
void main(){ float side=float(gl_VertexID&1)*2.-1.; vec3 b=vec3(aP.x,aQ.z,aP.y); float w=max(.10+.05*aQ.y,uPx.x*distance(uEye,b)*(1.1+.6*aQ.y)); vec3 p=b+vec3(aP.z,0.,aP.w)*side*w; vL=vec3(aQ.xy,side); vP=p; gl_Position=uVP*vec4(p,1.); }`
export const LINK_FS =
  COMMON +
  `
uniform float uAlpha; in vec3 vL; in vec3 vP; out vec4 o;
void main(){ float e=max(1.-vL.z*vL.z,0.), f=fract(vL.x*.16-uTime*.10); float a=e*(.22+.78*pow(f,3.))*uAlpha*(.35+.25*vL.y); o=vec4(mix(vec3(.45,.85,1.),vec3(1.,.9,.7),1.-uNight)*a*mix(.8,.55,uNight),0.); }`

export const DOWN_FS =
  HEAD +
  `uniform sampler2D uT; uniform vec3 uK; in vec2 vUV; out vec4 o;
void main(){ vec2 e=uK.xy; vec3 c=texture(uT,vUV).rgb*4.; c+=texture(uT,vUV+e).rgb+texture(uT,vUV-e).rgb+texture(uT,vUV+vec2(e.x,-e.y)).rgb+texture(uT,vUV+vec2(-e.x,e.y)).rgb; c/=8.;
  if(uK.z>0.){ float l=max(c.r,max(c.g,c.b)); c=min(c,vec3(24.)); c*=smoothstep(uK.z*.6,uK.z*1.8,l); } o=vec4(c,1.); }`
export const UP_FS =
  HEAD +
  `uniform sampler2D uT; uniform vec3 uK; in vec2 vUV; out vec4 o;
void main(){ vec2 e=uK.xy; vec3 c=texture(uT,vUV+vec2(-e.x*2.,0.)).rgb+texture(uT,vUV+vec2(e.x*2.,0.)).rgb+texture(uT,vUV+vec2(0.,e.y*2.)).rgb+texture(uT,vUV-vec2(0.,e.y*2.)).rgb;
  c+=2.*(texture(uT,vUV+e).rgb+texture(uT,vUV-e).rgb+texture(uT,vUV+vec2(e.x,-e.y)).rgb+texture(uT,vUV+vec2(-e.x,e.y)).rgb); o=vec4(c/12.*uK.z,1.); }`
export const FINAL_FS =
  HEAD +
  `uniform sampler2D uT,uB; uniform vec4 uG; in vec2 vUV; out vec4 o; // exposure, bloom, vignette, time
vec3 film(vec3 x){ mat3 a=mat3(.59719,.076,.0284,.35458,.90834,.13383,.04823,.01566,.83777), b=mat3(1.60475,-.10208,-.00327,-.53108,1.10813,-.07276,-.07367,-.00605,1.07602);
  x=a*x; x=(x*(x+.0245786)-.000090537)/(x*(.983729*x+.432951)+.238081); return clamp(b*x,0.,1.); }
void main(){ vec3 c=texture(uT,vUV).rgb+texture(uB,vUV).rgb*uG.y; vec2 q=vUV-.5; c*=uG.x*(1.-uG.z*dot(q,q)); c=film(c); float l=dot(c,vec3(.2126,.7152,.0722)); c=mix(vec3(l),c,1.10);
  c=mix(c*12.92,1.055*pow(max(c,1e-5),vec3(1./2.4))-.055,step(.0031308,c)); c+=(fract(sin(dot(gl_FragCoord.xy,vec2(12.9898,78.233))+uG.w)*43758.5453)-.5)/255.; o=vec4(c,1.); }`
