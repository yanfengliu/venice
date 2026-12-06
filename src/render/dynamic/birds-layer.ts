// GPU-instanced Adriatic Seagulls & Piazza San Marco Pigeons: 160 articulated V-winged birds
// wheeling naturally above the Grand Canal, Rialto, Bacino di San Marco, Santa Lucia and Piazza
// San Marco in a single instanced draw call with vertex-shader wing flapping.

import * as THREE from 'three';
import { project } from '../../shared/geo.ts';

interface BirdTrack {
  cx: number;
  cy: number;
  rx: number;
  ry: number;
  alt: number;
  speed: number;
  phase: number;
  scale: number;
  flapSpeed: number;
  isPigeon: boolean;
}

const mat4 = new THREE.Matrix4();
const pos = new THREE.Vector3();
const euler = new THREE.Euler(0, 0, 0, 'YXZ');
const quat = new THREE.Quaternion();
const scl = new THREE.Vector3();
const col = new THREE.Color();

function hash1(n: number): number {
  let h = Math.imul(n | 0, 2654435761);
  h = Math.imul(h ^ (h >>> 15), 2246822519);
  return ((h ^ (h >>> 13)) >>> 0) / 4294967296;
}

/** Build a crisp 8-triangle soaring bird geometry (+Z forward, +/-X wingspan, vertex-colored white & slate wingtips). */
function makeBirdGeometry(): THREE.BufferGeometry {
  // Coordinates in metres (normalized wingspan ~1.35 m for Adriatic herring gull)
  const verts = new Float32Array([
    // Left inner wing
    0.0, 0.02, 0.24, -0.34, 0.04, 0.04, 0.0, 0.0, -0.22,
    // Left outer wingtip
    -0.34, 0.04, 0.04, -0.68, -0.02, -0.10, -0.14, 0.0, -0.14,
    // Right inner wing
    0.0, 0.02, 0.24, 0.0, 0.0, -0.22, 0.34, 0.04, 0.04,
    // Right outer wingtip
    0.34, 0.04, 0.04, 0.14, 0.0, -0.14, 0.68, -0.02, -0.10,
    // Slender tail fan
    0.0, 0.0, -0.18, -0.10, 0.0, -0.44, 0.10, 0.0, -0.44,
    // Slender body crest
    0.0, 0.07, 0.36, -0.07, 0.01, -0.18, 0.07, 0.01, -0.18,
  ]);
  const colors = new Float32Array([
    0.96, 0.96, 0.94, 0.88, 0.90, 0.92, 0.92, 0.92, 0.90,
    0.84, 0.86, 0.89, 0.28, 0.32, 0.36, 0.86, 0.88, 0.90,
    0.96, 0.96, 0.94, 0.92, 0.92, 0.90, 0.88, 0.90, 0.92,
    0.84, 0.86, 0.89, 0.86, 0.88, 0.90, 0.28, 0.32, 0.36,
    0.92, 0.92, 0.90, 0.86, 0.86, 0.85, 0.86, 0.86, 0.85,
    0.97, 0.96, 0.94, 0.94, 0.93, 0.91, 0.94, 0.93, 0.91,
  ]);
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(verts, 3));
  geom.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geom.computeVertexNormals();
  return geom;
}

export class BirdsLayer {
  readonly group = new THREE.Group();
  private readonly mesh: THREE.InstancedMesh;
  private readonly tracks: BirdTrack[] = [];
  private readonly uTime = { value: 0 };

  constructor() {
    this.group.name = 'venice-birds';

    // Soaring seagull hubs across iconic Venetian waterways + Piazza San Marco pigeon flock
    const gullHubs: [number, number, number, number, number][] = [
      [...project(45.4328, 12.3408), 210, 42, 34], // Bacino di San Marco & Riva degli Schiavoni
      [...project(45.4310, 12.3345), 185, 36, 26], // Punta della Dogana & Salute
      [...project(45.4382, 12.3358), 145, 34, 24], // Ponte di Rialto & Erberia market
      [...project(45.4410, 12.3215), 165, 32, 18], // Santa Lucia & Scalzi
      [...project(45.4265, 12.3330), 220, 40, 18], // Giudecca Canal & San Giorgio
    ];
    let id = 1;
    for (const [hx, hy, radius, baseAlt, count] of gullHubs) {
      for (let i = 0; i < count; i += 1) {
        const r1 = hash1(id * 17 + 3);
        const r2 = hash1(id * 31 + 11);
        const r3 = hash1(id * 47 + 23);
        const dir = i % 2 === 0 ? 1 : -1;
        this.tracks.push({
          cx: hx + (r1 - 0.5) * radius * 0.75,
          cy: hy + (r2 - 0.5) * radius * 0.75,
          rx: radius * (0.28 + r3 * 0.62),
          ry: radius * (0.24 + hash1(id * 61) * 0.58),
          alt: baseAlt + (hash1(id * 73) - 0.35) * 26,
          speed: dir * (0.065 + hash1(id * 89) * 0.085),
          phase: hash1(id * 101) * Math.PI * 2,
          scale: 0.92 + hash1(id * 113) * 0.42,
          flapSpeed: 3.4 + hash1(id * 127) * 2.2,
          isPigeon: false,
        });
        id += 1;
      }
    }
    // Iconic Piazza San Marco circling pigeon flocks (tighter, lower, swift figure-8 / oval wheeling)
    const [smX, smY] = project(45.4342, 12.3381);
    for (let i = 0; i < 40; i += 1) {
      const r1 = hash1(id * 19 + 5);
      const r2 = hash1(id * 37 + 13);
      const flock = i < 20 ? 0 : 1;
      this.tracks.push({
        cx: smX + (flock === 0 ? -18 : 22) + (r1 - 0.5) * 18,
        cy: smY + (flock === 0 ? 6 : -8) + (r2 - 0.5) * 14,
        rx: 28 + hash1(id * 53) * 26,
        ry: 16 + hash1(id * 67) * 16,
        alt: 9 + hash1(id * 79) * 16,
        speed: (flock === 0 ? 1 : -1) * (0.24 + hash1(id * 97) * 0.14),
        phase: flock * 2.1 + (i % 20) * 0.14 + hash1(id * 107) * 0.4,
        scale: 0.55 + hash1(id * 131) * 0.18,
        flapSpeed: 7.2 + hash1(id * 139) * 2.5,
        isPigeon: true,
      });
      id += 1;
    }

    const geom = makeBirdGeometry();
    const phases = new Float32Array(this.tracks.length * 2);
    for (let i = 0; i < this.tracks.length; i += 1) {
      phases[i * 2] = this.tracks[i].phase;
      phases[i * 2 + 1] = this.tracks[i].flapSpeed;
    }
    geom.setAttribute('aBirdFlap', new THREE.InstancedBufferAttribute(phases, 2));

    const mat = new THREE.MeshLambertMaterial({
      vertexColors: true,
      side: THREE.DoubleSide,
    });
    const uTimeRef = this.uTime;
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uBirdTime = uTimeRef;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nattribute vec2 aBirdFlap;\nuniform float uBirdTime;')
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
          float wingDist = abs(transformed.x);
          // Alternate gliding pauses with brisk sinusoidal wingbeats for realistic Adriatic gulls!
          float glide = 0.45 + 0.55 * smoothstep(-0.2, 0.5, sin(uBirdTime * 0.55 + aBirdFlap.x * 3.0));
          float beat = sin(uBirdTime * aBirdFlap.y + aBirdFlap.x * 6.2831);
          transformed.y += wingDist * (0.48 * beat * glide + 0.14);`,
        );
    };
    mat.customProgramCacheKey = () => 'venice-birds-flap';

    this.mesh = new THREE.InstancedMesh(geom, mat, this.tracks.length);
    this.mesh.name = 'venice-birds-flock';
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
    this.mesh.renderOrder = 7;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < this.tracks.length; i += 1) {
      if (this.tracks[i].isPigeon) col.setHex(i % 3 === 0 ? 0x9aa4ae : 0x7c8791);
      else col.setHex(0xffffff);
      this.mesh.setColorAt(i, col);
    }
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
    this.group.add(this.mesh);
    this.update(0, 1);
  }

  update(animSeconds: number, dayStrength: number): void {
    // Gulls & pigeons roost at night and soar actively from dawn through golden hour
    this.mesh.visible = dayStrength > 0.12;
    if (!this.mesh.visible) return;
    this.uTime.value = animSeconds;
    for (let i = 0; i < this.tracks.length; i += 1) {
      const b = this.tracks[i];
      const th = b.phase + animSeconds * b.speed;
      const x = b.cx + Math.cos(th) * b.rx;
      const y = b.cy + Math.sin(th) * b.ry;
      const vx = -Math.sin(th) * b.rx * b.speed;
      const vy = Math.cos(th) * b.ry * b.speed;
      const z = b.alt + Math.sin(th * 2.0 + b.phase) * (b.isPigeon ? 1.8 : 4.2);
      const heading = Math.atan2(vy, vx);
      // Gentle natural banking tilt into the turn
      const bank = (b.speed >= 0 ? -1 : 1) * (b.isPigeon ? 0.28 : 0.18);
      euler.set(0, heading + Math.PI / 2, bank);
      quat.setFromEuler(euler);
      pos.set(x, z, -y);
      scl.set(b.scale, b.scale, b.scale);
      mat4.compose(pos, quat, scl);
      this.mesh.setMatrixAt(i, mat4);
    }
    this.mesh.instanceMatrix.needsUpdate = true;
  }
}
