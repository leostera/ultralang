// Display-referred color and packed half-precision UV displacement.
@group(0) @binding(0) var<storage,read> params: array<i32>;
@group(0) @binding(1) var<storage,read> image: array<vec2u>;

@vertex fn cover(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
    return vec4f(select(-1.,3.,i==1u),select(-1.,3.,i==2u),0.,1.);
}

fn rgb(c: u32) -> vec3f {
    return vec3f(vec3u(c,c>>8u,c>>16u) & vec3u(255u));
}

fn at(pos: vec2i, size: vec2i) -> vec3f {
    let a=clamp(pos,vec2i(0),size-vec2i(1));
    return rgb(image[u32(a.y*size.x+a.x)].x);
}

fn trail(pos: vec2f, size: vec2i) -> vec3f {
    let a=vec2i(floor(pos));
    let t=fract(pos);
    let top=mix(at(a,size),at(a+vec2i(1,0),size),t.x);
    let bottom=mix(at(a+vec2i(0,1),size),at(a+vec2i(1),size),t.x);
    return mix(top,bottom,t.y);
}

@fragment fn expose(@builtin(position) frag: vec4f) -> @location(0) vec4f {
    let size=vec2i(params[0],params[1]);
    let spot=floor(frag.xy);
    let index=u32(spot.y)*u32(size.x)+u32(spot.x);
    let s=image[index];
    var color=rgb(s.x);
    let d=unpack2x16float(s.y)*vec2f(size);
    let speed=length(d);
    if(params[508]!=0 && speed>1.5){
        let delta=d*(min(1.,f32(size.x)*.0375/speed)*.084);
        let sum=trail(spot-2.*delta,size)+trail(spot-delta,size)+trail(spot+delta,size)+trail(spot+2.*delta,size);
        color=mix(color,sum*.25,.68*smoothstep(1.5,8.,speed));
    }
    if(params[509]!=0){
        var g=index*65537u+u32(params[2])*1973u;
        g=(g^(g>>16u))*0x7feb352du;
        g=(g^(g>>15u))*0x846ca68bu;
        color+=vec3f((f32(g&255u)+f32((g>>16u)&255u)-255.)*.0105);
    }
    return vec4f(floor(clamp(color+.5,vec3f(0.),vec3f(255.)))*(1./255.),1.);
}
