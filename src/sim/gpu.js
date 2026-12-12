// Small GPGPU helpers on top of three.js: float render targets, ping-pong pairs,
// full-screen passes and point-scatter passes. Written instead of GPUComputationRenderer
// because the sim needs multiple render targets (MRT) and additive/max scatter passes.

import * as THREE from 'three';

export function checkCapabilities(renderer) {
  const gl = renderer.getContext();
  const isWebGL2 = typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext;
  const colorBufferFloat = !!gl.getExtension('EXT_color_buffer_float');
  const floatBlend = !!gl.getExtension('EXT_float_blend');
  const timerQuery = !!gl.getExtension('EXT_disjoint_timer_query_webgl2');
  const maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE);
  const maxDrawBuffers = gl.getParameter(gl.MAX_DRAW_BUFFERS);
  const problems = [];
  if (!isWebGL2) problems.push('WebGL2 is not available.');
  if (!colorBufferFloat) problems.push('Float render targets (EXT_color_buffer_float) are not supported.');
  if (maxDrawBuffers < 2) problems.push('Multiple render targets are not supported.');
  return { isWebGL2, colorBufferFloat, floatBlend, timerQuery, maxTextureSize, maxDrawBuffers, ok: problems.length === 0, problems };
}

export function createTarget(width, height, { type = THREE.FloatType, count = 1 } = {}) {
  const rt = new THREE.WebGLRenderTarget(width, height, {
    type,
    format: THREE.RGBAFormat,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    wrapS: THREE.ClampToEdgeWrapping,
    wrapT: THREE.ClampToEdgeWrapping,
    depthBuffer: false,
    stencilBuffer: false,
    generateMipmaps: false,
    count,
  });
  return rt;
}

export class PingPong {
  constructor(width, height, options) {
    this.read = createTarget(width, height, options);
    this.write = createTarget(width, height, options);
  }
  swap() {
    const t = this.read;
    this.read = this.write;
    this.write = t;
  }
  dispose() {
    this.read.dispose();
    this.write.dispose();
  }
}

export function dataTexture(data, width, height) {
  const tex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.FloatType);
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

const FULLSCREEN_VERT = /* glsl */ `
in vec3 position;
void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

// Shared GLSL helpers prepended to every sim shader.
export const GLSL_COMMON = /* glsl */ `
precision highp float;
precision highp int;
precision highp sampler2D;

uint pcg(uint v) {
  uint state = v * 747796405u + 2891336453u;
  uint word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
  return (word >> 22u) ^ word;
}
// Uniform random in [0, 1) from three integers.
float rand3(uint a, uint b, uint c) {
  return float(pcg(a ^ pcg(b ^ pcg(c)))) / 4294967296.0;
}
`;

/** A full-screen pass rendering a fragment shader into a target. */
export class FullscreenPass {
  constructor(fragmentShader, uniforms = {}) {
    this.material = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: GLSL_COMMON + fragmentShader,
      uniforms,
      depthTest: false,
      depthWrite: false,
    });
    this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.material);
    this.mesh.frustumCulled = false;
    this.scene = new THREE.Scene();
    this.scene.add(this.mesh);
    this.uniforms = this.material.uniforms;
  }
  render(renderer, camera, target) {
    renderer.setRenderTarget(target);
    renderer.render(this.scene, camera);
  }
  dispose() {
    this.material.dispose();
    this.mesh.geometry.dispose();
  }
}

/**
 * A point-scatter pass: draws `count` points (one per unit, gl_VertexID = unit index)
 * into a target with additive or max blending. The vertex shader decides where each
 * point lands (or culls it by moving it off-screen).
 */
export class ScatterPass {
  constructor(vertexShader, fragmentShader, uniforms, count, blend = 'add') {
    this.material = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: GLSL_COMMON + vertexShader,
      fragmentShader: GLSL_COMMON + fragmentShader,
      uniforms,
      depthTest: false,
      depthWrite: false,
      transparent: true,
      blending: THREE.CustomBlending,
      blendEquation: blend === 'max' ? THREE.MaxEquation : THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
      blendEquationAlpha: blend === 'max' ? THREE.MaxEquation : THREE.AddEquation,
      blendSrcAlpha: THREE.OneFactor,
      blendDstAlpha: THREE.OneFactor,
    });
    this.geometry = new THREE.BufferGeometry();
    this.setCount(count);
    this.points = new THREE.Points(this.geometry, this.material);
    this.points.frustumCulled = false;
    this.scene = new THREE.Scene();
    this.scene.add(this.points);
    this.uniforms = this.material.uniforms;
  }
  setCount(count) {
    // three.js needs a position attribute to know how many vertices to draw; the shader
    // ignores it and uses gl_VertexID. One byte per vertex keeps it small.
    if (this.count === count) return;
    this.count = count;
    this.geometry.setAttribute('position', new THREE.BufferAttribute(new Uint8Array(count), 1));
    this.geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), Infinity);
  }
  render(renderer, camera, target) {
    renderer.setRenderTarget(target);
    renderer.render(this.scene, camera);
  }
  dispose() {
    this.material.dispose();
    this.geometry.dispose();
  }
}

/** Clears a render target to zero without disturbing the renderer's clear colour. */
export function clearTarget(renderer, target) {
  const prevColor = new THREE.Color();
  renderer.getClearColor(prevColor);
  const prevAlpha = renderer.getClearAlpha();
  renderer.setRenderTarget(target);
  renderer.setClearColor(0x000000, 0);
  renderer.clear(true, false, false);
  renderer.setClearColor(prevColor, prevAlpha);
}
