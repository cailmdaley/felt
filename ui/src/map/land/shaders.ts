// Every shader the map draws with, as WebGL2 (GLSL ES 3.00) source.
import { EARTH, vec3 } from './earth.js'
import { SEASON } from './season.js'
const HEAD = `#version 300 es
precision highp float; precision highp int; precision highp sampler2D;
`
// World constants, shared samplers, the season and the sky, used by everything that is lit.
const common = (height: string) =>
  HEAD +
  `
uniform sampler2D uH;      // height, world units: r32f with its own mip chain (nearest), or packed while the ground is baked
uniform vec4 uWorld;       // x0, z0, size, texels
uniform vec3 uEye; uniform float uTime;
uniform vec3 uSunDir, uSunCol, uZenith, uHorizon, uGlow, uAmb; uniform float uNight, uHaze;
${SEASON}
vec2 toUV(vec2 p){ return (p-uWorld.xy)/uWorld.z; }
float hTexel(ivec2 q,int l){ ivec2 s=textureSize(uH,l); vec4 t=texelFetch(uH,clamp(q,ivec2(0),s-1),l); return ${height}; }
float hAt(vec2 uv,int l){ vec2 s=vec2(textureSize(uH,l)), t=uv*s-.5; vec2 f=fract(t); ivec2 q=ivec2(floor(t));
  return mix(mix(hTexel(q,l),hTexel(q+ivec2(1,0),l),f.x),mix(hTexel(q+ivec2(0,1),l),hTexel(q+ivec2(1,1),l),f.x),f.y); }
/* Height of the ground at a place as it is drawn close to: Engine.ground, for what is laid on it. */
float stand(vec2 p){ float n=exp2(floor(log2(uWorld.w)+.001)); vec2 t=toUV(p)*n, c=floor(t), f=t-c; float b=hAt((c+vec2(1,0))/n,0), e=hAt((c+vec2(0,1))/n,0), a, d;
  if(mod(c.x+c.y,2.)>.5) return f.x+f.y<1.?hAt(c/n,0)*(1.-f.x-f.y)+b*f.x+e*f.y:hAt((c+1.)/n,0)*(f.x+f.y-1.)+e*(1.-f.x)+b*(1.-f.y);
  a=hAt(c/n,0); d=hAt((c+1.)/n,0); return f.y>f.x?a*(1.-f.y)+e*(f.y-f.x)+d*f.x:a*(1.-f.x)+b*(f.x-f.y)+d*f.y; }
float h21(vec2 p){ p=fract(p*vec2(123.34,345.45)); p+=dot(p,p+34.345); return fract(p.x*p.y); }
/* Sky radiance: a zenith to horizon gradient, warmed toward the sun. */
vec3 sky(vec3 d){
  float y=max(d.y,0.), s=max(dot(d,uSunDir),0.);
  vec3 c=mix(uHorizon,uZenith,1.-exp(-y*3.2));
  c+=uGlow*(pow(s,5.)*.35+pow(s,48.)*.6)*exp(-y*2.2);
  return c; }
/* Aerial perspective: light lost to, and gained from, the air on the way to the eye. */
vec4 airTo(vec3 p){
  vec3 v=p-uEye; float d=length(v); vec3 r=v/d;
  float thin=exp(-max(uEye.y,0.)*.012), a=1.-exp(-pow(d*uHaze,1.35)*mix(1.,thin,.86));
  return vec4(sky(normalize(vec3(r.x,max(r.y,0.)+.035,r.z))),a); }
vec3 through(vec4 air,vec3 c){ return mix(c*exp(-air.a*vec3(.05,.12,.28)),air.rgb,air.a); }
vec3 haze(vec3 c,vec3 p){ return through(airTo(p),c); }
`
export const COMMON = common('t.r')
/** Heights packed in 24 bits, because not every phone can draw into floats. */
const PACKED = common('dot(floor(t.rgb*255.+.5),vec3(65536.,256.,1.))/16777215.*14.-6.')
const PACK = `vec4 pack(float h){ float v=floor(clamp((h+6.)/14.,0.,1.)*16777215.+.5); return vec4(floor(v/65536.),floor(mod(v,65536.)/256.),mod(v,256.),255.)/255.; }`
export const QUAD_VS =
  HEAD + `out vec2 vUV; void main(){ vec2 p=vec2((gl_VertexID<<1)&2,gl_VertexID&2); vUV=p; gl_Position=vec4(p*2.-1.,1.,1.); }`

/** Rivers read smoothly along a wandering line, so that no corner of the coarse grid they were traced on shows. */
const RIVER = `
float riverAt(vec2 uv){ vec2 w=uWorld.xy+uv*uWorld.z, s=vec2(textureSize(uRiver,0)); uv+=((texture(uNo,w*.052).rg-.5)*.9+(texture(uNo,w*.21+.6).gr-.5)*.42)/uWorld.z;
  vec2 t=uv*s-.5, f=fract(t), g=1.-f; t=floor(t); vec2 w0=g*g*g/6., w1=(4.-6.*f*f+3.*f*f*f)/6., w3=f*f*f/6., w2=1.-w0-w1-w3, a=w0+w1, b=w2+w3, ta=(t-.5+w1/a)/s, tb=(t+1.5+w3/b)/s;
  return (texture(uRiver,ta).r*a.x+texture(uRiver,vec2(tb.x,ta.y)).r*b.x)*a.y+(texture(uRiver,vec2(ta.x,tb.y)).r*a.x+texture(uRiver,tb).r*b.x)*b.y; }
`
const CUBIC = `
/* Smooth height and slope from the coarse field: a cubic B-spline, so no texel edge shows in the light. */
vec3 smoothH(vec2 uv){ vec2 s=vec2(textureSize(uH,0)), t=uv*s-.5, f=fract(t); ivec2 q=ivec2(floor(t)); vec2 g=1.-f;
  vec4 wx=vec4(g.x*g.x*g.x,3.*f.x*f.x*f.x-6.*f.x*f.x+4.,3.*g.x*g.x*g.x-6.*g.x*g.x+4.,f.x*f.x*f.x)/6., wy=vec4(g.y*g.y*g.y,3.*f.y*f.y*f.y-6.*f.y*f.y+4.,3.*g.y*g.y*g.y-6.*g.y*g.y+4.,f.y*f.y*f.y)/6.;
  vec4 dx=vec4(-g.x*g.x,3.*f.x*f.x-4.*f.x,-3.*g.x*g.x+4.*g.x,f.x*f.x)*.5, dy=vec4(-g.y*g.y,3.*f.y*f.y-4.*f.y,-3.*g.y*g.y+4.*g.y,f.y*f.y)*.5; vec3 o=vec3(0.);
  for(int j=0;j<4;j++) for(int i=0;i<4;i++){ float h=hTexel(q+ivec2(i-1,j-1),0); o+=h*vec3(wx[i]*wy[j],dx[i]*wy[j],wx[i]*dy[j]); }
  return vec3(o.x,o.yz*s.x/uWorld.z); }
`
/** Baked once: the land with the relief its height field is too coarse to hold. Water runs down every slope and cuts it,
    each cut steering the smaller ones that join it. Packed in 24 bits, because not every phone can draw into floats.
    The river goes with them, where it is drawn, for what is built beside it.
    After the directional erosion noise of Rune Skovbo Johansen and Clay John. */
export const RELIEF_FS = COMMON + CUBIC + PACK + `
uniform sampler2D uRiver,uNo; in vec2 vUV; out vec4 o;
${RIVER}
/* One set of gullies across the slope: a crest line that stays sharp, a floor that is round. Height, then its two slopes. */
vec3 gully(vec2 p,vec2 dir){ vec2 ip=floor(p),fp=fract(p); vec2 v=vec2(0.);
  for(int j=-1;j<=2;j++) for(int i=-1;i<=2;i++){ vec2 c=ip+vec2(i,j), q=fp-vec2(i,j)-(vec2(h21(c+3.1),h21(c+17.3))-.5)*.7; float w=max(0.,exp(-dot(q,q)*2.)-.0111), m=dot(q,dir)*6.2832; v+=vec2(cos(m),sin(m))*w; }
  v/=max(length(v),1e-4); float r=sqrt(max(0.,(1.-v.x)*.5)); return vec3(1.-2.*r,-sqrt(max(0.,(1.+v.x)*.5))*sign(v.y)*dir*6.2832); }
void main(){ vec2 w=uWorld.xy+vUV*uWorld.z; vec3 b=smoothH(vUV); float h=b.x, land=smoothstep(.02,.30,h), riv=0.;
  if(h>.0){ vec4 n0=texture(uNo,w*.021), n1=texture(uNo,w*.11+.3); riv=riverAt(vUV); vec2 s=b.yz; float st=length(s);
    float cut=smoothstep(.10,.85,st)*(1.-riv), a=.150, f=.52+.0*n0.r; vec3 e=vec3(0.); vec2 q=w+(vec2(n0.r,n0.g)-.5)*2.4;
    for(int k=0;k<6;k++){ vec2 t=s+e.yz*.85; float l=length(t); vec2 d=vec2(-t.y,t.x)/max(l,1e-4)*min(1.,l*2.2); vec3 g=gully(q*f+float(k)*7.7,d); float m=k==0?1.:mix(.55,1.15,smoothstep(-.8,.6,e.x*4.));
      e+=vec3(g.x/f,g.yz)*a*cut*m*vec3(1.,1.,1.); a*=.80; f*=1.93; }
    float ridged=(1.-abs(n1.g*2.-1.))*.6+(1.-abs(texture(uNo,w*.31).r*2.-1.))*.4;
    h+=(e.x*(.55+.45*smoothstep(.4,2.2,h))+(ridged-.62)*.55*smoothstep(1.1,3.6,h)*smoothstep(.1,.5,st)+(n1.r-.5)*.05+(texture(uNo,w*.47).r-.5)*.016)*land;
    // hard beds stand out as ledges, broken where the face is broken
    float bed=.34, t=(h+(n1.r-.5)*1.1+(n0.g-.5)*.8+(texture(uNo,w*.31).g-.5)*.35)/bed, fr=fract(t), led=(smoothstep(.30,.72,fr)-fr)*bed; h+=led*smoothstep(.45,1.1,st)*smoothstep(.35,.6,texture(uNo,w*.19+.6).r)*land*.9;
    h-=.05*smoothstep(.10,.50,riv)*land; h=max(h,min(b.x,.03)); }
  o=vec4(pack(h).rgb,clamp(riv,0.,1.)); }`

/** The same heights at half the size, for a phone to stand things on. */
export const HALVE_FS = PACKED + PACK + `in vec2 vUV; out vec4 o; void main(){ ivec2 q=ivec2(gl_FragCoord.xy)*2; o=pack((hTexel(q,0)+hTexel(q+ivec2(1,0),0)+hTexel(q+ivec2(0,1),0)+hTexel(q+ivec2(1,1),0))*.25); o.a=texelFetch(uH,q,0).a; }`

/** Baked once: normal (rg), and for the bakes that follow, river (b) and how far a crest or a hollow (a). */
export const NORMAL_FS = PACKED + `
uniform sampler2D uRiver,uAlb,uNo; uniform float uCanopy; in vec2 vUV; out vec4 o;
${RIVER}
/* The forest seen as a surface: crowns heaped over the ground, so its edge and its hollows take the light. */
float bump(vec2 uv){ if(uCanopy<=0.) return 0.; vec2 p=uv*uWorld.z; return textureLod(uAlb,uv,0.).a*uCanopy*(.55+.5*h21(floor(uv*uWorld.w))+.7*texture(uNo,p*.47).r); }
float at(vec2 uv){ return hAt(uv,0)+bump(uv); }
void main(){ vec3 t=vec3(1.,-1.,0.)/uWorld.w; float e=uWorld.z/uWorld.w;
  float a=at(vUV+t.yy),b=at(vUV+t.zy),c=at(vUV+t.xy),d=at(vUV+t.yz),f=at(vUV+t.xz),g=at(vUV+t.yx),h=at(vUV+t.zx),i=at(vUV+t.xx);
  vec2 s=vec2(c+2.*f+i-a-2.*d-g,g+2.*h+i-a-2.*b-c)/(8.*e); vec3 n=normalize(vec3(-s.x,1.,-s.y));
  float lap=clamp((hAt(vUV,0)*4.-hAt(vUV+t.yz*2.,0)-hAt(vUV+t.xz*2.,0)-hAt(vUV+t.zy*2.,0)-hAt(vUV+t.zx*2.,0))/(4.*e)*.5+.5,0.,1.);
  o=vec4(n.xz*.5+.5,uCanopy>0.?0.:riverAt(vUV),lap); }`

/** What each place carries, for the bakes: height, normal, covers and noises at several sizes. */
const PLACE = `
uniform sampler2D uN,uC1,uC2,uNo; in vec2 vUV; out vec4 o;
`
/** Worked land: how lately anyone was there, from quiet to busy. */
const LUSH = `float lushOf(float fresh,float mott,float wide){ return smoothstep(.03,.42,fresh+(mott-.5)*.34+max(-wide,0.)*.35); }
float badOf(float stray,float mott){ return smoothstep(.42,.80,stray+(mott-.5)*.75); }
vec4 coverAt(vec2 uv,vec4 n0,vec4 n1,vec4 n2){ return texture(uC1,uv+((n0.gr-.5)*5.+(n1.rg-.5)*2.6+(n2.rg-.5)*.7)/uWorld.z); }
`
/**
 * Baked once: how much of the ground the snow hides today.
 *
 * A balance kept month by month over two years: what falls while the air is cold, less what melts
 * by the warmth of the air and by the sun that reaches a slope lying that way at that latitude
 * (the melt of Hock and Pellicciotti: degree days and radiation). Wind lifts snow off what stands
 * in it and lays it down behind (the sheltering of Winstral, looked for upwind); more falls where
 * the wind is pushed up a range; faces too steep to hold it let it down on the ground below; and
 * hollows keep what crests lose. People tread it down where they work, so that shows through it.
 */
export const SNOW_FS = PACKED + PLACE + LUSH + `
void main(){ vec2 p=uWorld.xy+vUV*uWorld.z; float h=hAt(vUV,0); if(h<=0.){ o=vec4(0.); return; }
  float lat=latAt(p.y), d=abs(lat)*57.29578, base=airAt(lat,h)-.3*lat*57.29578*uYear.x, swing=.3*lat*57.29578;
  if(base-abs(swing)>3.){ o=vec4(0.); return; } // no month is cold enough here: most of the land is done
  vec4 nt=texture(uN,vUV), n0=texture(uNo,p*.021), n1=texture(uNo,p*.11+.3), n2=texture(uNo,p*.47), n3=(texture(uNo,mat2(.8,.6,-.6,.8)*p*.83+.6)+texture(uNo,mat2(.29,.957,-.957,.29)*p*.57)-1.)*.75+.5, nm=(texture(uNo,mat2(.6,.8,-.8,.6)*p*.33)+texture(uNo,mat2(.92,-.39,.39,.92)*p*.21+.5)-1.)*.75+.5; vec2 nx=nt.xy*2.-1.; vec3 N=vec3(nx.x,sqrt(max(.01,1.-dot(nx,nx))),nx.y);
  vec4 c1=coverAt(vUV,n0,n1,n2); float wide=texture(uC2,vUV).g-.5, crest=nt.a-.5, mott=n0.r*.5+n1.g*.3+n2.r*.2, steep=length(N.xz)/N.y;
  // the wind blows from the west: how high does the land upwind of here stand above it?
  vec2 W=normalize(vec2(1.,-.28)+(n0.rg-.5)*.7)/uWorld.z; float up=-9., t=.2; for(int k=0;k<9;k++){ up=max(up,(hAt(vUV-W*t,0)-h)/(t+.12)); t*=1.55; }
  float rise=max(hAt(vUV+W*1.4,0),0.)-max(hAt(vUV-W*2.4,0),0.);
  float lie=1.+1.1*smoothstep(.02,.55,up)-.80*smoothstep(-.02,-.34,up);
  // what slides off the faces above comes to rest where the slope eases
  vec2 g=-N.xz/max(length(N.xz),.02)/uWorld.z; float slid=0.; t=.10; for(int k=0;k<4;k++){ vec2 q=textureLod(uN,vUV+g*t,0.).xy*2.-1.; slid+=smoothstep(.62,.80,length(q))*.45; t*=1.8; }
  float hold=1.-smoothstep(.75,1.50,steep+(nm.r-.5)*.4); lie=max(lie*hold+slid*hold-crest*1.5*(1.-.5*hold),0.);
  float fall=.10*(1.+.8*exp(-d*d/150.)+.8*exp(-(d-48.)*(d-48.)/220.))*(1.+.30*h)*(1.+1.1*clamp(rise,-.55,1.))*lie*max(.12,.42+.50*n1.r+.36*nm.g+.40*n3.r);
  float S=0., tl=tan(lat);
  for(int k=0;k<24;k++){ float a=float(k-23)*.5235988, T=base+swing*(uYear.x*cos(a)-uYear.y*sin(a)); // k = 23 is today
    float dec=.4084*(cos(a+.4992)*uYear.x-sin(a+.4992)*uYear.y), H=acos(clamp(-tl*tan(dec),-1.,1.)), sd=sin(dec), cd=cos(dec), sl=sin(lat), cl=cos(lat);
    float sun=max(0.,N.y*(H*sl*sd+cl*cd*sin(H))+N.z*(sl*cd*sin(H)-H*cl*sd)-N.x*.10*sin(H))*.3183*820.;
    S=clamp(S+fall*smoothstep(3.,-2.,T)-(.042*max(T,0.)+.0021*sun*smoothstep(-1.5,3.,T)),0.,1.4); }
  // worked ground and bare badland keep only a dusting, so what they say can still be read
  float lush=lushOf(c1.b,mott,wide), bad=badOf(c1.g,mott); S=min(S,mix(9.,.050,max(lush,bad*.9)));
  S*=exp((nm.r-.5)*1.3+(n3.r-.5)*1.5); o=vec4(S/(S+.05)); }`

const MASKS = PLACE + LUSH + `
uniform sampler2D uSnow;
/* What every place is made of. Read twice, once for its colour and once for its substance, so both agree. */
struct Ground { vec3 alb; float wood,rock,snow,riv,bad,lush,sand; };
Ground ground(vec2 uv){ Ground g; vec2 p=uWorld.xy+uv*uWorld.z; float h=hAt(uv,0); vec4 nt=texture(uN,uv), n0=texture(uNo,p*.021), n1=texture(uNo,p*.11+.3), n2=texture(uNo,p*.47), n3=(texture(uNo,mat2(.8,.6,-.6,.8)*p*.53+.7)+texture(uNo,mat2(.29,.957,-.957,.29)*p*.37)-1.)*.75+.5;
  vec4 c1=coverAt(uv,n0,n1,n2); vec3 c2=texture(uC2,uv).rgb; vec2 nx=nt.xy*2.-1.; float ny=sqrt(max(0.,1.-dot(nx,nx))), slope=1.-ny, crest=nt.a-.5;
  float link=c1.r, stray=c1.g, tone=c1.a, wide=c2.g-.5, mott=n0.r*.5+n1.g*.3+n2.r*.2;
  // where it lies and what time of year it has there
  float lat=latAt(p.y+(n0.b-.5)*14.), T=airAt(lat,h)+(n1.r-.5)*4.; vec2 yr=yearAt(lat); float hot=1.-smoothstep(.16,.50,abs(lat)), cold=1.-smoothstep(0.,9.,T), spring=max(-yr.y,0.)*smoothstep(2.,8.,T)*smoothstep(20.,12.,T), fall=turned(T,yr), summer=max(yr.x,0.);
  g.snow=texture(uSnow,uv).r; float laden=g.snow*smoothstep(1.5,-3.,T);
  // quiet land is gold, freshly worked land is green
  g.lush=lushOf(c1.b,mott,wide);
  vec3 dry=mix(${vec3(EARTH.dry[0])},${vec3(EARTH.dry[1])},n1.r), wet=mix(${vec3(EARTH.wet[0])},${vec3(EARTH.wet[1])},n1.g);
  dry=mix(dry,mix(${vec3(EARTH.hotDry[0])},${vec3(EARTH.hotDry[1])},smoothstep(.40,.62,n0.g)),hot*.8); wet=mix(wet,mix(${vec3(EARTH.hotWet[0])},${vec3(EARTH.hotWet[1])},n1.g),hot*.8); // the tropics: savanna on red earth, and deep green
  dry=mix(dry,mix(${vec3(EARTH.coldDry[0])},${vec3(EARTH.coldDry[1])},n1.r),cold*.75); wet=mix(wet,mix(${vec3(EARTH.coldWet[0])},${vec3(EARTH.coldWet[1])},n1.g),cold*.7); // winter: straw, and grass gone dull
  dry=mix(dry,${vec3(EARTH.springDry)},spring*.45); wet=mix(wet,mix(${vec3(EARTH.springWet[0])},${vec3(EARTH.springWet[1])},n1.g),spring*.7);
  dry=mix(dry,mix(${vec3(EARTH.fallDry[0])},${vec3(EARTH.fallDry[1])},smoothstep(.48,.60,n0.r)),fall*.75); wet=mix(wet,${vec3(EARTH.fallWet)},fall*.55); // autumn: russet grass and heather
  dry=mix(dry,vec3(.250,.160,.075),smoothstep(.55,.85,n2.g)*.4); wet=mix(wet,vec3(.150,.165,.045),smoothstep(.55,.85,n2.g)*.40);
  dry=mix(dry,dry.grb*vec3(1.15,.80,1.05),tone*.28*(1.-cold)); wet=mix(wet,wet*vec3(.75,.92,1.55),tone*.6); // each country's own earth, gold to sage
  vec3 alb=mix(dry,wet,g.lush);
  // spring flowers in drifts, most of them where the grass is fresh
  float drift=smoothstep(.52,.72,n2.b*.6+n1.b*.4)*(spring*.75+summer*smoothstep(.6,1.4,h)*smoothstep(2.4,1.5,h)*.5)*mix(.35,1.,g.lush); vec3 bloom=n0.a<.46?vec3(.46,.085,.045):n0.a<.52?vec3(.52,.40,.045):n0.a<.57?vec3(.27,.13,.42):vec3(.55,.50,.46); alb=mix(alb,bloom,drift*.27);
  alb*=.78+.44*n3.r;
  alb=mix(alb,alb*.62+vec3(.085,.088,.080),smoothstep(.0,.35,g.snow)*.55); // rime on the grass round the snow
  // stray notes: bare, banded badland
  g.bad=badOf(stray,mott); float band=.5+.5*sin(h*34.+n0.g*9.+n1.r*3.);
  vec3 bl=mix(${vec3(EARTH.bad[0])},${vec3(EARTH.bad[1])},smoothstep(.25,.75,band)); bl=mix(mix(vec3(.43,.240,.130),vec3(.36,.205,.120),n1.g),bl,smoothstep(.02,.14,slope)); bl=mix(bl,vec3(.33,.105,.060),smoothstep(.72,.95,band)*.5*smoothstep(.03,.18,slope));
  alb=mix(alb,bl*(.75+.5*n3.r),g.bad*.88);
  // cited notes: forest, thinning with height and on cliffs, its edge broken up
  float dn=link*.95+(n0.r-.5)*.8+(n1.r-.5)*.55+(n2.r-.5)*.50+(n3.r-.5)*.28+max(-wide,0.)*.5-crest*.5-g.bad*.4;
  g.wood=smoothstep(.40,.50,dn)*(1.-smoothstep(1.9,2.7,h+(n1.r-.5)*.8+(n3.r-.5)*.6))*(1.-smoothstep(.24,.36,slope+(n3.r-.5)*.08))*smoothstep(.05,.13,h);
  float pine=needles(lat,h,n0.r), hang=leafed(T,yr), hue=smoothstep(.36,.64,texture(uNo,mat2(.36,.93,-.93,.36)*p*.71).g*.5+texture(uNo,mat2(.93,-.36,.36,.93)*p*.97+.4).b*.5);
  vec3 fir=mix(${vec3(EARTH.fir[0])},${vec3(EARTH.fir[1])},g.lush); fir=mix(fir,mix(vec3(.080,.070,.022),vec3(.034,.066,.022),g.lush),smoothstep(.45,.8,n2.g)*.6);
  vec3 broad=mix(${vec3(EARTH.bare)},leaves(T,yr,hue,g.lush),hang); vec3 tree=mix(broad,fir,smoothstep(.35,.65,pine+(n3.g-.5)*.5)); tree*=.72+.55*n1.g; tree*=.66+.68*n3.a;
  tree=mix(tree,SNOW,laden*mix(.50,.26,pine)); // boughs carry some of the snow, and it shows between bare ones
  // rock where it is steep, scree under it
  g.rock=smoothstep(.13,.25,slope+(n2.r-.5)*.10+(n3.g-.5)*.05+max(h-2.4,0.)*.06+max(crest,0.)*.10); float st=texture(uNo,vec2(h*.42+n1.r*.30,(p.x+p.y)*.04+n0.r*.3)).r;
  vec3 rk=mix(${vec3(EARTH.rock[0])},${vec3(EARTH.rock[1])},smoothstep(.25,.75,st)*.55+n2.g*.25+n1.r*.2); rk=mix(rk,vec3(.225,.145,.095),smoothstep(.55,.8,n0.g)*.55); rk*=1.+crest*1.1; rk=mix(rk,bl*.8,g.bad*.55);
  vec3 scree=mix(vec3(.21,.19,.165),vec3(.27,.245,.20),n3.g); float talus=smoothstep(.07,.13,slope)*(1.-g.rock)*smoothstep(.7,2.,h)*(1.-g.wood); alb=mix(alb,scree,talus*.7);
  alb=mix(alb,tree,g.wood); alb=mix(alb,rk*(.72+.56*n3.r),g.rock);
  // rivers widen as they gather water, and their banks stay green. How far a place lies inside the water is kept, so that the edge can be drawn sharp however close it is
  float rw=nt.b+(n1.g-.5)*.03+(n3.r-.5)*.02-.012*smoothstep(.10,.30,slope); float river=smoothstep(.30,.38,rw); g.riv=clamp(.5+(rw-.345)*.9,0.,1.); float bank=smoothstep(.01,.20,nt.b)*(1.-river); alb=mix(alb,mix(vec3(.034,.080,.020),vec3(.080,.125,.034),n3.r),bank*.75*(1.-g.wood)*(1.-.6*cold)); alb=mix(alb,vec3(.30,.26,.185),smoothstep(.285,.325,rw)*(1.-river)*smoothstep(.52,.64,n2.g+(n3.g-.5)*.4)*.6); alb=mix(alb,vec3(.03,.06,.06),river*.8);  g.wood*=1.-smoothstep(.20,.31,rw); g.rock*=1.-river;
  g.sand=(1.-smoothstep(.035,.085,h+(n2.r-.5)*.07+(n1.r-.5)*.10))*(1.-smoothstep(.05,.16,slope))*mix(.25,1.,smoothstep(.38,.56,n0.b+(n1.g-.5)*.4)); alb=mix(alb,mix(${vec3(EARTH.sand[0])},${vec3(EARTH.sand[1])},hot)*(.85+.3*n3.g),g.sand*.9); alb*=mix(.55,1.,smoothstep(.0,.035,h)); g.wood*=1.-g.sand; g.snow*=smoothstep(.01,.05,h); g.alb=alb; return g; }
`
/** Baked once: the ground's colour without its snow, square-root encoded (rgb), and how much forest stands on it (a). */
export const ALBEDO_FS = PACKED + MASKS + `void main(){ Ground g=ground(vUV); o=vec4(sqrt(clamp(g.alb,0.,1.)),g.wood); }`
/** Baked once: bare rock, snow (0.5 where it just hides the ground), how far inside a river (0.5 at the waterline) and stray notes. */
export const MATTER_FS = PACKED + MASKS + `void main(){ Ground g=ground(vUV); o=vec4(g.rock,g.snow,g.riv,g.bad); }`
/** Baked once, tiles: a face of broken rock. Its slopes (rg), its hollows (b) and its height (a). */
export const ROCK_FS =
  HEAD +
  `
uniform sampler2D uNo; in vec2 vUV; out vec4 o;
float r1(vec2 c,float k){ return fract(sin(dot(c,vec2(127.1,311.7))+k*74.7)*43758.5453); }
/* Slabs that lean against each other: every block is a cut stone, and the highest face shows. */
float slabs(vec2 p,vec2 n,float k){ vec2 q=p*n, ip=floor(q); float m=-9.; for(int j=-2;j<=2;j++) for(int i=-2;i<=2;i++){ vec2 c=ip+vec2(i,j), w=mod(c,n); vec2 d=q-c-vec2(r1(w,k),r1(w,k+1.)); float a=r1(w,k+5.)*3.; vec2 u=vec2(cos(a),sin(a)); vec2 e=abs(vec2(dot(d,u),dot(d,vec2(-u.y,u.x)))); vec2 t=(vec2(r1(w,k+2.),r1(w,k+3.))-.5)*1.1; m=max(m,r1(w,k+4.)*.8+dot(d,t)-max(max(e.x*1.1,e.y*.8),(e.x+e.y)*.72)*1.05); } return m; }
float face(vec2 p){ vec2 w=p+(texture(uNo,p).rg-.5)*.05; return slabs(w,vec2(5.,4.),1.)*.40+slabs(w,vec2(13.,11.),9.)*.22+slabs(p,vec2(31.,29.),17.)*.12+texture(uNo,p).r*.30+texture(uNo,p*5.).a*.05; }
void main(){ float e=1./512., h=face(vUV); vec2 g=vec2(face(vUV+vec2(e,0.))-face(vUV-vec2(e,0.)),face(vUV+vec2(0.,e))-face(vUV-vec2(0.,e))); float m=0.; for(int k=0;k<12;k++){ float a=float(k)*.5236; m+=face(vUV+vec2(cos(a),sin(a))*.022); }
  o=vec4(clamp(.5-g*7.,0.,1.),clamp(.5+(h-m/12.)*3.,0.,1.),clamp(h*1.25+.10,0.,1.)); }`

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
in vec2 vUV; out vec4 o;
void main(){ vec2 p=vUV*uWorld.z; vec3 L=lightAt(uWorld.y+p.y); float h=max(hAt(vUV,0),0.)+.012; vec2 d=normalize(L.xz+1e-5); float s=max(L.y,.01)/max(length(L.xz),.02);
  float t=.12,m=1.;
  for(int i=0;i<44;i++){ float y=h+s*t; if(y>6.) break; int l=t<1.5?0:t<5.?1:2; float c=y-max(hAt((p+d*t)/uWorld.z,l),0.); m=min(m,c*9./t+.5); if(m<0.) break; t+=max(.09,min(t*.13,.9)); }
  m=clamp(m,0.,1.); o=vec4(m*m*(3.-2.*m),0.,0.,1.); }`

/** What anything lit on the land reads: sun, shadow, sky, firelight, clouds and mist. */
export const LIT = `
uniform sampler2D uN,uAO,uSh,uC2,uNo,uNg,uLit; uniform float uLens,uPicked; uniform vec2 uTree;
/* The glow of lit threads on what stands near them. It lights a town, and never drowns it. */
vec3 firelight(vec2 uv){ vec3 l=textureLod(uLit,uv,0.).rgb; l*=l; return l/(1.+1.5*max(l.r,max(l.g,l.b)))*mix(1.7,2.3,uNight); }
uniform float uPix;
/* Cloud shadow and mist drift on the same slow wind. */
float cloudOf(float a,float b){ return 1.-.55*smoothstep(.5,.78,a*.68+b*.36); }
float cloudShade(vec2 p){ vec2 w=uTime*vec2(.05,.022); return cloudOf(texture(uNo,(p+w*6.)*.0062).r,texture(uNo,(p*1.7-w*3.)*.0118+.37).g); }
float mist(vec3 p,vec2 uv){ float m=texture(uC2,uv).b; if(m<.004) return 0.; vec2 w=uTime*vec2(.035,.015);
  float n=texture(uNo,(p.xz+w*2.)*.031).r*.65+texture(uNo,(p.xz-w)*.083+.5).g*.35; return clamp(m*smoothstep(.40,.78,n+.02)*exp(-max(p.y-.12,0.)*2.6),0.,.62); }
`
export const TERRAIN_VS =
  COMMON +
  LIT +
  `
layout(location=0) in vec2 aG; layout(location=1) in vec4 aN; // node: x, z, size, level
uniform mat4 uVP; uniform vec2 uLod; // split factor, finest level
out vec3 vP,vL; out vec4 vAir; out float vShade;
/* The noise as it is between corners this far apart. */
float between(vec2 p,float k,int c){ return textureLod(uNo,p,log2(max(1.,.5*k*float(textureSize(uNo,0).x))))[c]; }
void main(){ float n=32.; vec2 w=aN.xy+aG/n*aN.z; float d=distance(uEye,vec3(w.x,0.,w.y));
  float k=clamp((d/(uLod.x*aN.z*2.)-.72)/.24,0.,1.); vec2 g=aG-fract(aG*.5)*2.*k; w=aN.xy+g/n*aN.z;
  float l=max(uLod.y-aN.w,0.); int i=int(l); vec2 uv=toUV(w);
  float h=mix(hAt(uv,i),hAt(uv,i+1),aN.w>=uLod.y?0.:k);
  vP=vec3(w.x,h,w.y); gl_Position=uVP*vec4(vP,1.);
  // what the air does changes slowly, and the corners are a few pixels apart: worked out here it costs a tenth
  float s=aN.z/n; vec2 q=uTime*vec2(.05,.022); vAir=airTo(vP); vL=lightAt(vP.z); vShade=cloudOf(between((w+q*6.)*.0062,s*.0062,0),between((w*1.7-q*3.)*.0118+.37,s*.0201,1)); }`

export const TERRAIN_FS = COMMON + LIT + `
uniform sampler2D uAlb,uMat,uRk,uClear; in vec3 vP,vL; in vec4 vAir; in float vShade; out vec4 o;
void main(){
  if(vP.y<-.25){ o=vec4(0.); return; } // the sea covers it. A discard would cost a phone its test for hidden ground
  vec2 uv=toUV(vP.xz); vec3 L=vL; vec4 nt=texture(uN,uv), al=texture(uAlb,uv), mt=texture(uMat,uv); float dist=distance(uEye,vP), px=dist*uPix;
  vec2 nxz=nt.xy*2.-1.; vec3 N=vec3(nxz.x,sqrt(max(0.,1.-dot(nxz,nxz))),nxz.y), alb=al.rgb*al.rgb; float wood=al.a, rock=mt.r, open=1.-wood*.92, snow=smoothstep(.10,.74,mt.g)*open, run=mt.b, bad=mt.a;
  vec3 V=normalize(uEye-vP); float occ=1.;
  // grain finer than the bakes hold, only where it is close enough to be seen
  float near=1.-smoothstep(.018,.075,px);
  if(near>0.){
    mat2 ro=mat2(.8,.6,-.6,.8); vec2 q0=ro*vP.xz, dn=vec2(0.); float soft=max(0.,(1.-rock)*(1.-snow)*(1.-wood)*1.03-.03); // a part that would not show is not read
    if(soft>0.||snow>.01||run>.3){ vec4 g1=texture(uNo,vP.xz*1.9), g2=texture(uNo,q0*.71); float d1=(g1.r+g2.r)*.5-.5; // grass and stones stand out of thin snow, and the wind works the rest into ripples
      snow=mix(snow,smoothstep(.22,.78,mt.g+d1*.85*smoothstep(.02,.4,mt.g)*smoothstep(1.,.75,mt.g))*open,near*near); run+=d1*.10*near; alb*=1.+d1*.75*soft*near; dn=(vec2(g1.g,g2.g)-.5)*.5*snow*(1.-wood); }
    if(soft>0.) dn+=((texture(uNg,q0*.83).rg-.5)*.55+(texture(uNg,vP.xz*2.3).rg-.5)*.75)*soft;
    if(rock>.02){ // rock is laid on the face it belongs to, from the side and from the front, never smeared down from above
      vec3 aw=abs(N); aw=pow(aw,vec3(7.)); aw=max(aw/(aw.x+aw.y+aw.z)-.05,0.); aw/=aw.x+aw.y+aw.z; vec3 q=vP*vec3(.40,.31,.40), q2=vP*vec3(1.43,1.13,1.43)+.31, b=vec3(0.), b2=vec3(0.); vec4 r1=vec4(0.), r2=vec4(0.), r, s;
      if(aw.x>0.){ r=texture(uRk,q.zy,-.6); s=texture(uRk,q2.yz,-.6); r1+=r*aw.x; r2+=s*aw.x; b.zy+=(r.rg-.5)*aw.x; b2.yz+=(s.rg-.5)*aw.x; }
      if(aw.y>0.){ r=texture(uRk,q.xz,-.6); s=texture(uRk,q2.zx,-.6); r1+=r*aw.y; r2+=s*aw.y; b.xz+=(r.rg-.5)*aw.y; b2.zx+=(s.rg-.5)*aw.y; }
      if(aw.z>0.){ r=texture(uRk,q.xy,-.6); s=texture(uRk,q2.yx,-.6); r1+=r*aw.z; r2+=s*aw.z; b.xy+=(r.rg-.5)*aw.z; b2.yx+=(s.rg-.5)*aw.z; }
      // snow lies in the hollows of the rock and thins out over its edges
      float lie=smoothstep(.44,.56,mt.g+((.5-r1.a)*1.05+(.5-r2.a)*.80)*smoothstep(.08,.45,mt.g)*smoothstep(1.05,.85,mt.g)); snow=mix(snow,lie,near*rock);
      float k=near*rock*mix(1.,.40,snow); N=normalize(N+(b*2.6+b2*1.7)*k); alb*=mix(1.,(.22+1.4*r1.a)*(.45+1.*r2.a),rock*(1.-snow)*near); occ=mix(1.,clamp(r1.b*2.6-.35,.15,1.1)*clamp(r2.b*2.2-.2,.35,1.1),k); }
    N=normalize(N-vec3(dn.x,0.,dn.y)*near); }
  // the waterline, as sharp as the picture. In hard frost a river is a road of ice, swept in places
  float line=max(px*.8,.010), riv=smoothstep(.5-line,.5+line,run); alb=mix(alb,mix(vec3(.21,.185,.14),vec3(.33,.29,.22),nt.a),smoothstep(.462,.488,run)*(1.-riv)*(1.-rock)*near*.8);
  if(riv>.01){ float ice=smoothstep(-4.,-9.,airAt(latAt(vP.z),vP.y)); alb=mix(alb,vec3(.30,.42,.50),riv*ice); snow*=1.-riv*(1.-ice*smoothstep(.35,.65,nt.a+mt.g*.3)); riv*=1.-ice; }
  alb=mix(alb,SNOW,snow);
  float bare=uTree.y>0.?1.-smoothstep(uTree.x,uTree.y,dist):0.;
  if(wood>.01&&bare>0.){ // trees stand here: this is the floor beneath them, needles and shade, its edge ragged
    vec4 l1=texture(uNo,vP.xz*1.3+.4), l2=texture(uNo,vP.xz*.55); snow=mix(snow,smoothstep(.34,.66,mt.g+(l1.r-.5)*.5),wood*bare); float f=smoothstep(.30,.75,wood+(l1.r-.5)*.8+(l2.g-.5)*.6)*bare*(1.-rock), clear=smoothstep(.15,.75,texture(uClear,uv).r+(l2.b-.5)*.7+(l1.b-.5)*.4); alb=mix(alb,(alb*.9+vec3(.040,.041,.014))*(.55+.5*l1.r+.45*l2.r),clear*wood*bare*(1.-rock)); alb=mix(alb,SNOW,snow*wood*bare); f*=1.-clear; f*=1.-.65*snow; alb=mix(alb,mix(vec3(.020,.030,.012),vec3(.050,.050,.022),l1.g),f*.85); N=normalize(mix(N,vec3(N.x*.4,1.,N.z*.4),f)); occ*=mix(1.,.6,f); }
  float f=wood*(1.-smoothstep(.03,.12,px))*(1.-bare); if(f>.005){ vec4 cr=texture(uNo,vP.xz*.36+.11), cg=texture(uNg,vP.xz*.36+.11); alb*=mix(1.,.46+1.12*smoothstep(.1,.95,cr.b),f); N=normalize(N-vec3(cg.b-.5,0.,cg.a-.5)*1.3*f); }
  // light
  float ao=texture(uAO,uv).r*occ, cl=vShade, sh=texture(uSh,uv).r*cl, nl=max(dot(N,L),0.);
  vec3 amb=mix(uHorizon*.60+uAmb*.45,uAmb*1.25,N.y*.5+.5)*mix(ao,ao*ao,.25);
  vec3 bounce=uSunCol*vec3(.30,.23,.15)*max(dot(N,normalize(vec3(-L.x,.35,-L.z))),0.)*.20*ao;
  vec3 c=alb*(uSunCol*nl*sh*mix(1.,occ,.4)+amb+bounce);
  c+=alb*vec3(1.5,1.7,.6)*uSunCol*wood*(1.-bare)*pow(max(dot(-V,L),0.),3.)*sh*.7;
  // snow lets light in and gives back the blue of the sky
  if(snow>.01){ vec3 H=normalize(L+V); c+=snow*(uSunCol*sh*(pow(max(dot(N,H),0.),30.)*.10+max(0.,.25-abs(nl-.12))*vec3(.05,.07,.12))+uZenith*ao*.10); }
  /* the farther off, the more ripples share a pixel, and the wider and fainter they spread the sun */
  if(riv>.02){ float rough=mix(260.,55.,smoothstep(2.,14.,dist)); vec2 t=uTime*vec2(.03,.021); vec3 rn=normalize(vec3((texture(uNg,vP.xz*.9+t).rg-.5)*.35+(texture(uNg,vP.xz*2.7-t*2.).rg-.5)*.25,1.).xzy); float f=.02+.98*pow(1.-max(dot(rn,V),0.),5.); vec3 rr=reflect(-V,rn);
    vec3 bed=mix(vec3(.010,.046,.062),vec3(.050,.095,.082),1.-smoothstep(.50,.66,run)); vec3 w=bed*(uAmb*1.6+uSunCol*.40*sh)+sky(vec3(rr.x,abs(rr.y),rr.z))*(f*.95+.04)*ao+uSunCol*sh*pow(max(dot(rn,normalize(L+V)),0.),rough)*mix(2.4,.2,smoothstep(2.,14.,dist))*mix(1.,.4,smoothstep(.6,.95,V.y)); c=mix(c,w,riv); }
  // firelight thrown on the ground by threads that are lit
  c+=(min(alb,vec3(.30))*.9+.035)*firelight(uv)*(.55+.45*N.y);
  if(uLens>.001){ float g=dot(c,vec3(.3,.55,.15)); vec3 q=mix(vec3(g)*.42*vec3(.8,.95,1.15),vec3(1.25,.34,.08)*(g*1.5+.05),smoothstep(.2,.8,bad)); c=mix(c,q,uLens); }
  // the border of the country that is marked: a line as wide whatever the distance, a glow inside it, the rest a little back
  if(uPicked>.001){ float d=(texture(uLit,uv).a*2.-1.)*1.6, w=max(px*1.4,.012), e=1.-smoothstep(w*.55,w*1.25,abs(d)), g=step(0.,d)*exp(-d*2.6/max(1.,px*14.)); vec3 pale=vec3(.80,.90,1.)*mix(1.,.34,uNight); // cool, since a path is gold
    c=mix(c,mix(vec3(dot(c,vec3(.3,.55,.15))),c,.72)*.74,smoothstep(.05,-.35,d)*uPicked); c=mix(c,pale*1.5,(e*.92+g*.16)*uPicked); }
  float mi=mist(vP,uv); vec3 mc=(uAmb*1.15+uSunCol*.30*cl); c=mix(c,mc,mi);
  o=vec4(through(vAir,c),1.); }`


/** The sea's hole in the standing half: nothing in its colour, its surface in the depth. */
export const SEA_VS =
  COMMON +
  `
uniform mat4 uVP; uniform vec3 uRy,uRz;
/* The sea is laid over the screen, not over the world: a triangle that ran to the horizon would lose so much precision that the waterline moved with the size of the picture. A plane's depth is a straight line up the screen, so three corners give all of it. */
float depth(float q){ vec3 d=uRz+uRy*q; vec4 c=uVP*vec4(d*uEye.y-uEye*d.y,-d.y); return c.z/c.w; }
void main(){ vec2 p=vec2((gl_VertexID<<1)&2,gl_VertexID&2)*2.-1.; float top=min(1.,-uRz.y/uRy.y-.05), a=depth(-1.), b=(depth(top)-a)/(top+1.); gl_Position=vec4(p,a+b*(p.y+1.),1.); }`
export const SEA_FS = HEAD + `out vec4 o; void main(){ o=vec4(0.); }`
/** The standing half with the sea poured into its hole. */
export const WATER_FS =
  COMMON +
  LIT +
  `
uniform sampler2D uStill; uniform vec3 uRx,uRy,uRz; in vec2 vUV; out vec4 o;
/* Fair-weather cloud riding over the open sea, never over land, and gone before you come down to it: high up it gives the land its size. */
vec4 cloud(vec3 vP,vec3 V,vec3 L,float far,float big,vec2 jag){ vec2 p=vP.xz+V.xz/max(V.y,.2)*3.4, uv=toUV(p), ed=min(uv,1.-uv); uv+=(jag-.5)*.024;
  float open=mix(1.,smoothstep(1.7,3.8,-hTexel(ivec2(clamp(uv,0.,.999)*vec2(textureSize(uH,0))),0)),smoothstep(0.,.03,min(ed.x,ed.y))); if(open<=0.) return vec4(0.); vec2 q=p+uTime*vec2(.3,.132); vec4 m=texture(uNo,q*.021), d=texture(uNo,q*.021+L.xz*.022), e=texture(uNo,q*.093);
  float k=big*.42+m.r*.80+(m.a-.5)*.25+(e.r-.5)*.34+(e.a-.5)*.14, a=smoothstep(.70,1.06,k)*open*far, lit=clamp(.60+(m.r-d.r)*2.4+(m.a-d.a)*.8+(e.r-.5)*.5+(k-.9)*.5,.12,1.3); return vec4(uSunCol*lit*mix(.12,.60,smoothstep(.0,.6,L.y))+uAmb*mix(vec3(.80,.95,1.15),vec3(1.),lit),a*.95); }
vec4 water(vec3 vP){ vec2 uv=toUV(vP.xz), ed=min(uv,1.-uv); vec3 L=lightAt(vP.z); float in1=smoothstep(0.,.04,min(ed.x,ed.y));
  float dep=mix(5.,max(-hAt(clamp(uv,0.,1.),0),0.),in1); vec3 V=uEye-vP; float dist=length(V); V/=dist;
  float t=uTime; vec2 p=vP.xz;
  mat2 ro=mat2(.8,.6,-.6,.8); float fd=1./(1.+dist*.012); vec2 g=(texture(uNg,ro*p*.041+t*vec2(.0021,.0013)).rg-.5)*.9*fd+(texture(uNg,p*.13-t*vec2(.0046,-.0030)).rg-.5)*.8*fd+(texture(uNg,p*.52+t*vec2(.011,.017)).rg-.5)*.75; if(dist<90.) g+=(texture(uNg,p*1.7-t*vec2(.03,.021)).rg-.5)*.5; // farther off a pixel holds whole waves, and sees none
  vec4 no=mix(texture(uNo,p*.09),texture(uNo,ro*p*.0213),.55); float sea=dep; dep*=mix(1.,mix(.45,2.4,smoothstep(.35,.65,no.b)),smoothstep(.03,.25,dep)); // shelves run wide here and drop off there
  float calm=mix(.45,1.,smoothstep(.0,1.6,dep)); vec3 N=normalize(vec3(-g.x*.34*calm,1.,-g.y*.34*calm));
  float cs=cloudShade(p), sh=mix(1.,texture(uSh,clamp(uv,0.,1.)).r,in1)*cs;
  // depth colour: pale sand through turquoise into indigo, clear in the tropics, green and dull with life towards the poles
  float lat=latAt(p.y), warm=1.-smoothstep(.18,.75,abs(lat));
  float path=dep*(1.9+.8/max(V.y,.25)); vec3 T=exp(-path*mix(${vec3(EARTH.takes[0])},${vec3(EARTH.takes[1])},warm));
  vec3 bed=mix(mix(${vec3(EARTH.bed[0])},${vec3(EARTH.bed[1])},warm)*(.8+.4*no.a),vec3(.05,.105,.085),smoothstep(.40,.62,no.r)*smoothstep(.05,.30,dep));
  float ca=dist<45.&&dep<3.?pow(1.-abs(texture(uNo,p*.42+g*.05+t*.008).g*2.-1.),5.)*exp(-dep*1.4):0.;
  vec3 light=uSunCol*max(L.y,.05)*sh+uAmb; vec3 deep=mix(${vec3(EARTH.deep[1])},vec3(.006,.052,.088),smoothstep(.35,.7,no.g)); deep=mix(${vec3(EARTH.deep[0])},deep*vec3(1.,1.08,1.12),smoothstep(-.1,.8,warm));
  vec3 c=(bed*T*(1.+ca*.7*sh*(1.-smoothstep(12.,45.,dist)))+deep*(1.-T)+mix(${vec3(EARTH.shelf[0])},${vec3(EARTH.shelf[1])},warm)*(1.-T.r)*T.g)*light;
  float f=.02+.98*pow(1.-max(dot(N,V),0.),5.); vec3 R=reflect(-V,N); R.y=abs(R.y)+.02; R=normalize(R); vec3 rf=sky(R);
  c=mix(c,rf*vec3(.72,.88,1.),clamp(f,0.,.62));
  vec3 H=normalize(L+V); float rough=mix(.05,.16,smoothstep(20.,260.,dist)); float a2=rough*rough, nh=max(dot(N,H),0.), dd=nh*nh*(a2-1.)+1.;
  c+=uSunCol*sh*min(a2/(3.14*dd*dd),40.)*.055*(f*6.+mix(.35,.10,smoothstep(.5,.9,V.y)))*mix(1.,.45,smoothstep(60.,200.,dist)); // from above or far off the glitter is spread thin
  // foam: a lip at the shore and slow sets rolling in
  if(dep<.30){ float fn=texture(uNo,p*.6+g*.1).r*.6+texture(uNo,p*2.1).g*.4, near=1.-smoothstep(25.,120.,dist);
  float set=fract(dep*7.+t*.06+no.g*2.6), lip=1.-smoothstep(.012,.045+.05*fn,dep), roll=smoothstep(.86,.97,set)*smoothstep(1.,.97,set)*(1.-smoothstep(.06,.30,dep))*smoothstep(.45,.6,no.a);
  float foam=clamp(lip*smoothstep(.35,.62,fn+.12)*.9+roll*smoothstep(.40,.68,fn)*.75,0.,1.)*in1*mix(.45,1.,near); c=mix(c,(uSunCol*max(L.y,.1)*sh+uAmb)*.62,foam*.85); }
  // where the winter is hard the sea freezes, from the shore out: fast ice, then floes with dark leads between them
  float frost=smoothstep(-2.,-16.,airAt(lat,0.)), pack=frost*1.5-.42*sea+(no.r-.5)*1.1-.35; if(frost>0.&&pack>-.12){ vec4 fl=texture(uNo,ro*p*.07+t*.0004); float soft=.10+dist*uPix*1.2/max(V.y,.12), floe=smoothstep(-.4*soft,soft,pack-(1.-fl.b)*.85+(fl.r-.5)*.25);
    vec3 ic=mix(vec3(.24,.36,.42),SNOW,smoothstep(-.1,.45,pack+(fl.a-.5)*.6)); c=mix(c,ic*(uSunCol*max(L.y,.05)*sh+uAmb*1.15),floe*.97); }
  vec3 lt=texture(uLit,clamp(uv,0.,1.)).rgb; c+=lt*lt*in1*mix(.25,1.2,uNight)*(.35+f*3.);
  if(uLens>.001) c=mix(c,vec3(dot(c,vec3(.3,.55,.15)))*vec3(.45,.6,.85),uLens*.7);
  float mi=mist(vec3(vP.x,.0,vP.z),clamp(uv,0.,1.))*in1; c=mix(c,uAmb*1.15+uSunCol*.30,mi);
  float far=smoothstep(70.,130.,dist)*smoothstep(.16,.34,V.y)*(1.-uLens); if(far>0.){ vec4 cu=cloud(vP,V,L,far,(1.-cs)*1.82,no.rg); c=mix(c,cu.rgb,cu.a); } c=haze(c,vP); vec3 fr=normalize(vP-uEye); vec3 air=sky(normalize(vec3(fr.x,.035,fr.z))); float edge=smoothstep(700.,1700.,dist); return vec4(edge>=1.||!(c.r>=0.&&c.r<1e4)?air:mix(c,air,edge),1.); }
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

/** Threads that are lit. Ember: running. Beam: needs you. Star: waiting for review. Gold star: newly found. */
export const LIGHT_VS =
  COMMON +
  `
layout(location=0) in vec4 aP; layout(location=1) in vec4 aK; // xyz, seed · kind, size, dim, selected
uniform mat4 uVP; uniform vec3 uRight,uUp; uniform vec2 uPx; // world units per pixel at distance 1, screen height
out vec2 vQ; flat out vec4 vK; out float vF;
void main(){ vec2 q=vec2(gl_VertexID&1,(gl_VertexID>>1)&1)*2.-1.; vec3 b=aP.xyz+vec3(0.,.10,0.); float d=distance(uEye,b); float px=uPx.x*d;
  vec3 p; bool beam=aK.x==1.&&gl_InstanceID>=0&&aK.y<0.;
  if(beam){ float w=clamp(.55,px*mix(16.,13.,uNight),px*42.), t=max(13.,px*230.); vec3 s=normalize(cross(vec3(0.,1.,0.),uEye-b)); p=b+s*q.x*w+vec3(0.,(q.y*.5+.5)*t,0.); }
  // never so large on screen that it hides the building it marks
  else { float lo=aK.x==1.?mix(34.,30.,uNight):aK.x==4.?mix(30.,26.,uNight):aK.x==0.?mix(24.,19.,uNight):aK.x==5.?mix(22.,16.,uNight):mix(25.,20.,uNight);
    float r=clamp(abs(aK.y),px*lo,px*(aK.x==1.?64.:48.)); p=b+uRight*q.x*r+uUp*q.y*r+normalize(uEye-b)*min(r*.6,d*.3); }
  vQ=q; vK=vec4(beam?3.:aK.x,aP.w,aK.z,aK.w); vF=d; gl_Position=uVP*vec4(p,1.); }`
export const LIGHT_FS =
  COMMON +
  `
in vec2 vQ; flat in vec4 vK; in float vF; out vec4 o;
void main(){ float r=length(vQ), dim=vK.z, far=smoothstep(12.,70.,vF);
  float nightScale=mix(.13,1.,far)*dim*1.5, dayScale=mix(.72,1.,far)*dim;
  vec3 nc, dc; float na, da, absorb=0.;
  if(vK.x==3.){ float y=vQ.y*.5+.5, x=abs(vQ.x), pulse=.82+.18*sin(uTime*1.7+vK.y*6.);
    float nEnv=pow(max(1.-y,0.),1.5)*pulse, dEnv=pow(max(1.-y,0.),1.35)*pulse;
    na=(exp(-x*x*90.)*1.5+exp(-x*x*9.)*.26)*nEnv*1.15; nc=mix(vec3(1.,.30,.42),vec3(1.,.55,.5),exp(-x*x*70.));
    float shaft=exp(-x*x*65.), sheath=exp(-x*x*10.);
    da=(shaft*3.2+sheath*.75)*dEnv; dc=mix(vec3(.92,.08,.22),vec3(1.,.48,.52),shaft);
    absorb=clamp((shaft*.82+sheath*.36)*dEnv*smoothstep(0.,.06,y),0.,.88)*dim; }
  else { if(r>1.) discard; float core=exp(-r*r*60.), halo=exp(-r*r*7.)*(1.-r*r), body=exp(-r*r*15.)*(1.-r*r), ink=exp(-r*r*6.)*(1.-r*r);
    if(vK.x==0.){ float b=.72+.28*sin(uTime*2.3+vK.y*40.)*sin(uTime*1.3+vK.y*17.);
      na=core*2.6+halo*.55*b; nc=mix(vec3(1.,.42,.08),vec3(1.,.82,.45),core);
      da=core*3.8+body*2.4*b+halo*.45*b; dc=mix(vec3(1.,.26,.02),vec3(1.,.82,.26),core);
      absorb=clamp(ink*.80+body*.65,0.,.92)*dayScale; }
    else if(vK.x==1.){ float w=fract(uTime*.33+vK.y), ring=exp(-pow((r-w)*22.,2.))*(1.-w)*.9;
      na=core*3.4+halo*.7+ring; nc=mix(vec3(1.,.24,.36),vec3(1.,.80,.74),core);
      da=core*4.4+body*2.4+ring*2.4; dc=mix(vec3(.98,.10,.24),vec3(1.,.78,.72),core);
      absorb=clamp(ink*.84+body*.72+ring*.68,0.,.94)*dayScale; }
    else if(vK.x==4.){ float ray=exp(-abs(vQ.x)*20.)*exp(-abs(vQ.y)*3.)+exp(-abs(vQ.y)*20.)*exp(-abs(vQ.x)*3.);
      na=core*3.+halo*.5+ray*1.5*(1.-r); nc=mix(vec3(1.,.62,.10),vec3(1.,.90,.55),core);
      da=core*4.2+body*1.8+ray*2.5*(1.-r); dc=mix(vec3(1.,.52,.02),vec3(1.,.92,.48),core);
      absorb=clamp((ink*.82+ray*.42*(1.-r)),0.,.92)*dayScale; }
    else if(vK.x==5.){
      na=core*2.0+halo*.38; nc=mix(vec3(.45,.78,.76),vec3(.92,.98,.97),core);
      da=core*2.6+body*1.65+halo*.35; dc=mix(vec3(.08,.58,.56),vec3(.82,.96,.93),core);
      absorb=clamp(ink*.84+body*.64,0.,.90)*dayScale; }
    else { float ray=exp(-abs(vQ.x)*17.)*exp(-abs(vQ.y)*3.2)+exp(-abs(vQ.y)*17.)*exp(-abs(vQ.x)*3.2);
      na=core*2.6+halo*.48+ray*.85*(1.-r); nc=mix(vec3(.24,.76,1.),vec3(.92,.99,1.),core);
      da=core*3.2+body*1.9+halo*.42+ray*2.2*(1.-r); dc=mix(vec3(.04,.52,.92),vec3(.82,.97,1.),core);
      absorb=clamp((ink*.88+body*.72+ray*.45*(1.-r)),0.,.95)*dayScale; }
    if(vK.w>.5){ float sel=exp(-pow((r-.82)*26.,2.)); na+=sel*1.4; da+=sel*2.2; absorb=max(absorb,sel*.78*dayScale); } }
  o=mix(vec4(dc*da*dayScale,absorb),vec4(nc*na*nightScale,0.),uNight); }`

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
