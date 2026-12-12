// Hero scene: a glass prism that splits the light coming from the cursor.
// The beam path is real 2D optics (Snell's law per wavelength, total internal
// reflection included), so the rainbow moves the way light would.
import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';

type V2 = { x: number; y: number };
const v = (x: number, y: number): V2 => ({ x, y });
const add = (a: V2, b: V2) => v(a.x + b.x, a.y + b.y);
const sub = (a: V2, b: V2) => v(a.x - b.x, a.y - b.y);
const mul = (a: V2, s: number) => v(a.x * s, a.y * s);
const dot = (a: V2, b: V2) => a.x * b.x + a.y * b.y;
const norm = (a: V2) => mul(a, 1 / Math.hypot(a.x, a.y));

// Exaggerated dispersion so the fan reads at hero scale.
const N_RED = 1.42;
const N_VIOLET = 1.66;
const N_MID = (N_RED + N_VIOLET) / 2;

function refract(d: V2, n: V2, eta: number): V2 | null {
  const cosi = -dot(n, d);
  const k = 1 - eta * eta * (1 - cosi * cosi);
  if (k < 0) return null;
  return norm(add(mul(d, eta), mul(n, eta * cosi - Math.sqrt(k))));
}
const reflect = (d: V2, n: V2) => sub(d, mul(n, 2 * dot(d, n)));

type Edge = { a: V2; b: V2; n: V2 };

function hit(o: V2, d: V2, e: Edge): number {
  const s = sub(e.b, e.a);
  const den = d.x * s.y - d.y * s.x;
  if (Math.abs(den) < 1e-9) return Infinity;
  const w = sub(e.a, o);
  const t = (w.x * s.y - w.y * s.x) / den;
  const u = (w.x * d.y - w.y * d.x) / den;
  return t > 1e-4 && u >= 0 && u <= 1 ? t : Infinity;
}

export type Path = { from: V2; entry: V2; inside: V2[]; exit: V2; red: V2; violet: V2 } | null;

/** Traces a ray from `from` aimed at `aim` through the triangle `edges`. */
export function trace(from: V2, aim: V2, edges: Edge[]): Path {
  let d = norm(sub(aim, from));
  let best = Infinity;
  let face: Edge | null = null;
  for (const e of edges) {
    const t = hit(from, d, e);
    if (t < best) (best = t), (face = e);
  }
  if (!face || dot(d, face.n) >= 0) return null;
  const entry = add(from, mul(d, best));
  const inDir = refract(d, face.n, 1 / N_MID);
  if (!inDir) return null;
  d = inDir;
  let p = entry;
  const inside: V2[] = [entry];
  for (let bounce = 0; bounce < 4; bounce++) {
    let tb = Infinity;
    let f: Edge | null = null;
    for (const e of edges) {
      if (e === face) continue;
      const t = hit(p, d, e);
      if (t < tb) (tb = t), (f = e);
    }
    if (!f) return null;
    p = add(p, mul(d, tb));
    inside.push(p);
    const inv = mul(f.n, -1);
    const red = refract(d, inv, N_RED);
    const violet = refract(d, inv, N_VIOLET);
    if (red && violet) return { from, entry, inside, exit: p, red, violet };
    d = reflect(d, f.n);
    face = f;
  }
  return null;
}

const spectrumGLSL = /* glsl */ `
vec3 spectrum(float t) {
  // red -> orange -> yellow -> green -> cyan -> blue -> violet
  vec3 c = vec3(0.0);
  c += vec3(1.0, 0.18, 0.22) * smoothstep(0.30, 0.0, abs(t - 0.02));
  c += vec3(1.0, 0.55, 0.12) * smoothstep(0.20, 0.0, abs(t - 0.2));
  c += vec3(1.0, 0.95, 0.25) * smoothstep(0.18, 0.0, abs(t - 0.36));
  c += vec3(0.25, 1.0, 0.45) * smoothstep(0.20, 0.0, abs(t - 0.52));
  c += vec3(0.2, 0.85, 1.0) * smoothstep(0.18, 0.0, abs(t - 0.67));
  c += vec3(0.25, 0.4, 1.0) * smoothstep(0.20, 0.0, abs(t - 0.82));
  c += vec3(0.6, 0.3, 1.0) * smoothstep(0.22, 0.0, abs(t - 0.98));
  return c;
}`;

function beamMaterial(color: THREE.Color, intensity: number) {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthTest: false,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    uniforms: { uColor: { value: color }, uI: { value: intensity } },
    vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }`,
    fragmentShader: `
      uniform vec3 uColor; uniform float uI; varying vec2 vUv;
      void main(){
        float x = vUv.y * 2.0 - 1.0;
        float core = exp(-x * x * 60.0);
        float halo = exp(-x * x * 5.0) * 0.35;
        float ends = smoothstep(0.0, 0.04, vUv.x) * smoothstep(1.0, 0.96, vUv.x);
        gl_FragColor = vec4(uColor * (core + halo) * uI * ends, 1.0);
      }`,
  });
}

/** A flat quad stretched between two points, `width` wide. */
class Beam {
  mesh: THREE.Mesh;
  constructor(mat: THREE.ShaderMaterial, private width: number) {
    this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mat);
    this.mesh.renderOrder = 10;
    this.mesh.frustumCulled = false;
  }
  set(a: V2, b: V2, z = 0) {
    const d = sub(b, a);
    const len = Math.hypot(d.x, d.y);
    this.mesh.visible = len > 1e-3;
    this.mesh.position.set((a.x + b.x) / 2, (a.y + b.y) / 2, z);
    this.mesh.rotation.z = Math.atan2(d.y, d.x);
    this.mesh.scale.set(len, this.width, 1);
  }
}

/** The dispersed fan: many thin wedges, each carrying its spectral position. */
class Fan {
  mesh: THREE.Mesh;
  private pos: Float32Array;
  private readonly n = 64;
  constructor() {
    const geo = new THREE.BufferGeometry();
    this.pos = new Float32Array(this.n * 9);
    const t = new Float32Array(this.n * 3);
    const r = new Float32Array(this.n * 3);
    for (let i = 0; i < this.n; i++) {
      const t0 = i / this.n;
      const t1 = (i + 1) / this.n;
      t.set([t0, t0, t1], i * 3);
      r.set([0, 1, 1], i * 3);
    }
    geo.setAttribute('position', new THREE.BufferAttribute(this.pos, 3));
    geo.setAttribute('aT', new THREE.BufferAttribute(t, 1));
    geo.setAttribute('aR', new THREE.BufferAttribute(r, 1));
    const mat = new THREE.ShaderMaterial({
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      uniforms: { uI: { value: 0.85 } },
      vertexShader: `attribute float aT; attribute float aR; varying float vT; varying float vR;
        void main(){ vT = aT; vR = aR; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }`,
      fragmentShader: `${spectrumGLSL}
        uniform float uI; varying float vT; varying float vR;
        void main(){
          float edge = smoothstep(0.0, 0.08, vT) * smoothstep(1.0, 0.92, vT);
          float fall = exp(-vR * 1.6) * 0.75 + 0.25;
          float near = smoothstep(0.0, 0.015, vR);
          vec3 c = spectrum(vT);
          c = mix(vec3(dot(c, vec3(0.33))), c, 1.35);
          gl_FragColor = vec4(max(c, 0.0) * edge * fall * near * uI, 1.0);
        }`,
    });
    this.mesh = new THREE.Mesh(geo, mat);
    this.mesh.renderOrder = 11;
    this.mesh.frustumCulled = false;
  }
  set(o: V2, red: V2, violet: V2, len: number) {
    const a0 = Math.atan2(red.y, red.x);
    let a1 = Math.atan2(violet.y, violet.x);
    if (a1 - a0 > Math.PI) a1 -= 2 * Math.PI;
    if (a0 - a1 > Math.PI) a1 += 2 * Math.PI;
    // Widen a little so the fan has body even at shallow angles.
    const mid = (a0 + a1) / 2;
    const half = Math.max(Math.abs(a1 - a0) / 2, 0.11) * Math.sign(a1 - a0 || 1);
    for (let i = 0; i < this.n; i++) {
      const b0 = mid - half + (2 * half * i) / this.n;
      const b1 = mid - half + (2 * half * (i + 1)) / this.n;
      this.pos.set([o.x, o.y, 0, o.x + Math.cos(b0) * len, o.y + Math.sin(b0) * len, 0, o.x + Math.cos(b1) * len, o.y + Math.sin(b1) * len, 0], i * 9);
    }
    (this.mesh.geometry.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    this.mesh.visible = true;
  }
}

export type PrismHandle = { dispose: () => void; setActive: (on: boolean) => void };

export function mountPrism(canvas: HTMLCanvasElement, opts: { reducedMotion: boolean }): PrismHandle | null {
  let renderer: THREE.WebGLRenderer;
  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
  } catch {
    return null;
  }
  renderer.setClearColor(0x000000, 1);
  // Neutral keeps the spectrum saturated where ACES would bleach it.
  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.toneMappingExposure = 1;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(32, 1, 0.1, 100);
  camera.position.set(0, 0, 16);

  // Prism: equilateral triangle, apex up, extruded along z.
  const S = 4.4;
  const h = (S * Math.sqrt(3)) / 2;
  const depth = 1.8;
  const tri = [new THREE.Vector2(0, (2 * h) / 3), new THREE.Vector2(-S / 2, -h / 3), new THREE.Vector2(S / 2, -h / 3)];
  const geo = new THREE.ExtrudeGeometry(new THREE.Shape(tri), { depth, bevelEnabled: false });
  geo.translate(0, 0, -depth / 2);
  geo.computeVertexNormals();

  // Optical glass drawn as light, not as a grey solid: Fresnel rims, a soft
  // reflection streak that slides with the viewpoint, and the beam scattering
  // inside the glass along its real path.
  const glassUniforms = {
    uA: { value: new THREE.Vector2() },
    uB: { value: new THREE.Vector2() },
    uC: { value: new THREE.Vector2() },
    uHas: { value: 0 },
    uBounce: { value: 0 },
    uStreak: { value: 0 },
  };
  const glass = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
    uniforms: glassUniforms,
    vertexShader: `
      varying vec3 vW; varying vec3 vN;
      void main(){
        vec4 w = modelMatrix * vec4(position, 1.0);
        vW = w.xyz; vN = normalize(mat3(modelMatrix) * normal);
        gl_Position = projectionMatrix * viewMatrix * w;
      }`,
    fragmentShader: `${spectrumGLSL}
      uniform vec2 uA; uniform vec2 uB; uniform vec2 uC; uniform float uHas; uniform float uBounce; uniform float uStreak;
      varying vec3 vW; varying vec3 vN;
      float seg(vec2 p, vec2 a, vec2 b, out float t){
        vec2 ab = b - a; t = clamp(dot(p - a, ab) / max(dot(ab, ab), 1e-5), 0.0, 1.0);
        return length(p - a - ab * t);
      }
      void main(){
        vec3 V = normalize(cameraPosition - vW);
        float facing = abs(dot(normalize(vN), V));
        float fres = pow(1.0 - facing, 4.0);
        bool cap = abs(vN.z) > 0.5;
        vec3 col = vec3(0.55, 0.6, 0.75) * fres * (cap ? 0.22 : 0.32);
        // a broad, faint reflection band that moves with the camera
        float band = dot(vW.xy, normalize(vec2(0.8, 1.0))) - uStreak;
        col += vec3(0.75, 0.8, 1.0) * exp(-band * band * 1.6) * 0.07;
        // the beam scattering inside the glass
        float t1; float d1 = seg(vW.xy, uA, uB, t1);
        float t2; float d2 = seg(vW.xy, uB, uC, t2);
        float g = exp(-d1 * d1 * 10.0) + uBounce * exp(-d2 * d2 * 10.0);
        float wide = exp(-d1 * d1 * 0.7) + uBounce * exp(-d2 * d2 * 0.7);
        float tt = mix(t1, 1.0, uBounce);
        vec3 tint = mix(vec3(1.0), spectrum(clamp(0.5 + (vW.y - mix(uB.y, uC.y, uBounce)) * 0.6, 0.0, 1.0)), smoothstep(0.55, 1.0, tt) * 0.6);
        col += tint * (g * 0.26 + wide * 0.014) * uHas * (cap ? 1.0 : 0.1);
        gl_FragColor = vec4(col, 1.0);
      }`,
  });
  const prism = new THREE.Group();
  const body = new THREE.Mesh(geo, glass);
  body.renderOrder = 5;
  prism.add(body);

  // Crisp, glowing edges: thin tubes so bloom gives them a real highlight.
  const edgeMat = (o: number) => new THREE.MeshBasicMaterial({ color: new THREE.Color(o, o, o * 1.05), transparent: true, blending: THREE.AdditiveBlending, depthWrite: false });
  const tube = (a: THREE.Vector3, b: THREE.Vector3, r: number, o: number) => {
    const m = new THREE.Mesh(new THREE.TubeGeometry(new THREE.LineCurve3(a, b), 1, r, 8), edgeMat(o));
    m.renderOrder = 6;
    prism.add(m);
  };
  const zf = depth / 2;
  for (let i = 0; i < 3; i++) {
    const a = tri[i];
    const b = tri[(i + 1) % 3];
    tube(new THREE.Vector3(a.x, a.y, zf), new THREE.Vector3(b.x, b.y, zf), 0.014, 1.25);
    tube(new THREE.Vector3(a.x, a.y, -zf), new THREE.Vector3(b.x, b.y, -zf), 0.01, 0.35);
    tube(new THREE.Vector3(a.x, a.y, zf), new THREE.Vector3(a.x, a.y, -zf), 0.01, 0.55);
  }
  // A point of light where the apex catches it.
  const apex = new THREE.Mesh(
    new THREE.PlaneGeometry(1, 1),
    new THREE.ShaderMaterial({
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }`,
      fragmentShader: `varying vec2 vUv; void main(){ vec2 p = (vUv - 0.5) * 2.0; float d = length(p); float star = exp(-abs(p.x) * 40.0) * exp(-abs(p.y) * 3.0) + exp(-abs(p.y) * 40.0) * exp(-abs(p.x) * 3.0); gl_FragColor = vec4(vec3(1.0) * (exp(-d * d * 30.0) * 0.9 + star * 0.35), 1.0); }`,
    }),
  );
  apex.position.set(0, (2 * h) / 3, zf);
  apex.scale.set(1.2, 1.2, 1);
  apex.renderOrder = 13;
  prism.add(apex);
  scene.add(prism);

  // Faint structure behind the glass so transmission has something to bend.
  const grid = new THREE.GridHelper(60, 60, 0x14151a, 0x0b0c10);
  grid.rotation.x = Math.PI / 2;
  grid.position.z = -9;
  scene.add(grid);

  // Dust for depth parallax.
  const dustN = 1400;
  const dustPos = new Float32Array(dustN * 3);
  for (let i = 0; i < dustN; i++) {
    dustPos.set([(Math.random() - 0.5) * 40, (Math.random() - 0.5) * 24, -12 + Math.random() * 16], i * 3);
  }
  const dustGeo = new THREE.BufferGeometry();
  dustGeo.setAttribute('position', new THREE.BufferAttribute(dustPos, 3));
  const dust = new THREE.Points(dustGeo, new THREE.PointsMaterial({ color: 0x9aa0b4, size: 0.035, transparent: true, opacity: 0.55, depthWrite: false }));
  scene.add(dust);

  const white = new THREE.Color(1.6, 1.6, 1.7);
  const incoming = new Beam(beamMaterial(white, 1.25), 0.24);
  const inner = new Beam(beamMaterial(new THREE.Color(1.1, 1.1, 1.2), 0.35), 0.2);
  const innerB = new Beam(beamMaterial(new THREE.Color(1.1, 1.1, 1.2), 0.35), 0.2);
  const fan = new Fan();
  const source = new THREE.Mesh(
    new THREE.PlaneGeometry(1, 1),
    new THREE.ShaderMaterial({
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }`,
      fragmentShader: `varying vec2 vUv; void main(){ float d = length(vUv - 0.5) * 2.0; gl_FragColor = vec4(vec3(1.5) * exp(-d * d * 9.0), 1.0); }`,
    }),
  );
  source.scale.set(0.7, 0.7, 1);
  source.renderOrder = 12;
  scene.add(incoming.mesh, inner.mesh, innerB.mesh, fan.mesh, source);

  const composer = new EffectComposer(renderer);
  composer.addPass(new RenderPass(scene, camera));
  const bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.7, 0.5, 0.32);
  composer.addPass(bloom);
  composer.addPass(new OutputPass());

  // Layout: prism to the right on wide screens, above the copy on narrow ones.
  const centre = v(3.4, 0.6);
  let narrow = false;
  const resize = () => {
    const w = canvas.clientWidth || window.innerWidth;
    const hh = canvas.clientHeight || window.innerHeight;
    narrow = w < 820;
    const dpr = Math.min(window.devicePixelRatio || 1, narrow ? 1.5 : 1.75);
    renderer.setPixelRatio(dpr);
    renderer.setSize(w, hh, false);
    composer.setPixelRatio(dpr);
    composer.setSize(w, hh);
    camera.aspect = w / hh;
    camera.position.z = narrow ? 27 : 16;
    camera.updateProjectionMatrix();
    if (narrow) (centre.x = -0.5), (centre.y = 4.0);
    else (centre.x = w / hh > 1.9 ? 4.6 : 3.4), (centre.y = 0.6);
    prism.position.set(centre.x, centre.y, 0);
    if (opts.reducedMotion) frame(0);
  };

  // Pointer, in normalised device coordinates.
  const pointer = { x: -0.55, y: 0.15, tx: -0.55, ty: 0.15, last: -1e9 };
  const onMove = (e: PointerEvent) => {
    if (e.pointerType === 'touch') return;
    const r = canvas.getBoundingClientRect();
    pointer.tx = ((e.clientX - r.left) / r.width) * 2 - 1;
    pointer.ty = -(((e.clientY - r.top) / r.height) * 2 - 1);
    pointer.last = performance.now();
  };
  window.addEventListener('pointermove', onMove, { passive: true });

  const ray = new THREE.Raycaster();
  const plane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);
  const tmp = new THREE.Vector3();
  const worldAt = (nx: number, ny: number): V2 => {
    ray.setFromCamera(new THREE.Vector2(nx, ny), camera);
    ray.ray.intersectPlane(plane, tmp);
    return v(tmp.x, tmp.y);
  };

  const triEdges = (): Edge[] => {
    const c = v(prism.position.x, prism.position.y);
    const pts = [v(0, (2 * h) / 3), v(-S / 2, -h / 3), v(S / 2, -h / 3)].map((p) => add(p, c));
    return [0, 1, 2].map((i) => {
      const a = pts[i];
      const b = pts[(i + 1) % 3];
      const s = norm(sub(b, a));
      return { a, b, n: v(s.y, -s.x) }; // outward for counter-clockwise order
    });
  };

  let active = true;
  let raf = 0;
  const clock = new THREE.Clock();

  function frame(t: number) {
    const idle = performance.now() - pointer.last > 2600;
    if (idle && !opts.reducedMotion) {
      // A slow sweep so the light keeps moving on touch screens and at rest.
      pointer.tx = narrow ? -0.6 + Math.sin(t * 0.35) * 0.3 : -0.62 + Math.sin(t * 0.3) * 0.18;
      pointer.ty = narrow ? 0.62 + Math.sin(t * 0.5) * 0.2 : 0.08 + Math.sin(t * 0.47) * 0.42;
    }
    const k = opts.reducedMotion ? 1 : 0.07;
    pointer.x += (pointer.tx - pointer.x) * k;
    pointer.y += (pointer.ty - pointer.y) * k;

    // Parallax: the camera leans toward the cursor; dust drifts at its depth.
    camera.position.x += (pointer.x * 0.6 - camera.position.x) * 0.05;
    camera.position.y += (pointer.y * 0.4 - camera.position.y) * 0.05;
    glassUniforms.uStreak.value = prism.position.x * 0.8 + prism.position.y + camera.position.x * 2.2 + Math.sin(t * 0.2) * 0.6;
    camera.lookAt(narrow ? 0 : 1.2, narrow ? 2.2 : 0.2, 0);
    prism.rotation.y = Math.sin(t * 0.25) * 0.06 + pointer.x * 0.04;
    dust.rotation.y = t * 0.01;

    const edgesNow = triEdges();
    let from = worldAt(pointer.x, pointer.y);
    // Keep the source outside the glass.
    const c = v(prism.position.x, prism.position.y);
    const off = sub(from, c);
    const dist = Math.hypot(off.x, off.y);
    if (dist < S * 0.75) from = add(c, mul(norm(dist ? off : v(-1, 0)), S * 0.75));
    source.position.set(from.x, from.y, 0);

    const path = trace(from, add(c, v(0, -h * 0.05)), edgesNow);
    if (path) {
      incoming.set(path.from, path.entry);
      inner.set(path.inside[0], path.inside[1]);
      const bounced = path.inside.length > 2;
      if (bounced) innerB.set(path.inside[1], path.inside[2]);
      innerB.mesh.visible = bounced;
      glassUniforms.uA.value.set(path.inside[0].x, path.inside[0].y);
      glassUniforms.uB.value.set(path.inside[1].x, path.inside[1].y);
      const c2 = path.inside[2] ?? path.inside[1];
      glassUniforms.uC.value.set(c2.x, c2.y);
      glassUniforms.uBounce.value = bounced ? 1 : 0;
      glassUniforms.uHas.value = 1;
      fan.set(path.exit, path.red, path.violet, 40);
    } else {
      // Missed the glass: the beam just runs on, unsplit.
      const d = norm(sub(c, from));
      incoming.set(from, add(from, mul(d, 60)));
      inner.mesh.visible = innerB.mesh.visible = false;
      fan.mesh.visible = false;
      glassUniforms.uHas.value = 0;
    }
    composer.render();
  }

  const loop = () => {
    raf = requestAnimationFrame(loop);
    if (active) frame(clock.getElapsedTime());
  };

  resize();
  const ro = new ResizeObserver(resize);
  ro.observe(canvas);
  if (opts.reducedMotion) frame(0);
  else loop();

  return {
    setActive(on) {
      active = on;
    },
    dispose() {
      cancelAnimationFrame(raf);
      ro.disconnect();
      window.removeEventListener('pointermove', onMove);
      composer.dispose();
      scene.traverse((o) => {
        const m = o as THREE.Mesh;
        m.geometry?.dispose();
        const mat = m.material as THREE.Material | THREE.Material[] | undefined;
        if (Array.isArray(mat)) mat.forEach((x) => x.dispose());
        else mat?.dispose();
      });
      renderer.dispose();
    },
  };
}
