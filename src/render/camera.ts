// Map-style desktop 3D camera for Venice: left-drag pan, right-drag / Shift-drag orbit & tilt,
// wheel zoom, WASD/QE/RV/ZX keyboard motion, smooth preset glides and entity follow mode.

import * as THREE from 'three';

const DEG = Math.PI / 180;

export interface CameraView {
  /** Focus point in map metres (x east, y north, h up). */
  x: number;
  y: number;
  h?: number;
  /** Distance from focus to eye in metres. */
  distance: number;
  /** Pitch above horizon in degrees (12..84). */
  tilt: number;
  /** Azimuth in degrees clockwise from north (0 = looking north). */
  bearing: number;
}

export interface CameraBounds {
  west: number;
  south: number;
  east: number;
  north: number;
}

/** How far the player can zoom (metres from focus to eye) and tilt (degrees above the horizon). */
export const CAMERA_LIMITS = { minDistance: 35, maxDistance: 5200, minTilt: 12, maxTilt: 84 } as const;

/** Stand `camera` at the eye of a map view, looking at the view's focus point. */
export function placeCamera(camera: THREE.PerspectiveCamera, view: Required<CameraView>): void {
  const tiltRad = view.tilt * DEG;
  const bearRad = view.bearing * DEG;
  const horiz = view.distance * Math.cos(tiltRad);
  const vert = view.distance * Math.sin(tiltRad);
  // Bearing 0 looks north (+mapY = -threeZ), so camera stands south (-mapY = +threeZ)
  const eyeX = view.x - Math.sin(bearRad) * horiz;
  const eyeY = view.y - Math.cos(bearRad) * horiz;
  const eyeH = Math.max(3, view.h + vert);
  camera.position.set(eyeX, eyeH, -eyeY);
  camera.lookAt(view.x, view.h, -view.y);
}

export class MapCamera {
  readonly camera: THREE.PerspectiveCamera;
  area: CameraBounds = { west: -2400, south: -1900, east: 2800, north: 1650 };

  private cur: Required<CameraView> = { x: 250, y: -150, h: 4, distance: 1200, tilt: 36, bearing: 22 };
  private target: Required<CameraView> = { ...this.cur };
  private followTarget: (() => { x: number; y: number; h?: number } | null) | null = null;
  private dragMode: 'none' | 'pan' | 'orbit' = 'none';
  private lastX = 0;
  private lastY = 0;
  private dragDist = 0;
  private readonly keys = new Set<string>();
  private readonly listeners: (() => void)[] = [];
  onClick?: (clientX: number, clientY: number) => void;

  constructor(camera: THREE.PerspectiveCamera, canvas: HTMLCanvasElement) {
    this.camera = camera;
    this.apply();

    const onPointerDown = (e: PointerEvent): void => {
      canvas.focus({ preventScroll: true });
      this.lastX = e.clientX;
      this.lastY = e.clientY;
      this.dragDist = 0;
      if (e.button === 2 || (e.button === 0 && e.shiftKey)) {
        this.dragMode = 'orbit';
      } else if (e.button === 0) {
        this.dragMode = 'pan';
      }
      if (this.dragMode !== 'none') canvas.setPointerCapture(e.pointerId);
    };

    const onPointerMove = (e: PointerEvent): void => {
      if (this.dragMode === 'none') return;
      const dx = e.clientX - this.lastX;
      const dy = e.clientY - this.lastY;
      this.lastX = e.clientX;
      this.lastY = e.clientY;
      this.dragDist += Math.hypot(dx, dy);

      if (this.dragMode === 'pan') {
        this.followTarget = null;
        const scale = (this.target.distance * 0.00145) / Math.max(0.25, Math.sin(this.target.tilt * DEG));
        const rad = this.target.bearing * DEG;
        const rightX = Math.cos(rad);
        const rightY = -Math.sin(rad);
        const fwdX = Math.sin(rad);
        const fwdY = Math.cos(rad);
        this.target.x -= (dx * rightX - dy * fwdX) * scale;
        this.target.y -= (dx * rightY - dy * fwdY) * scale;
        this.clampTarget();
      } else if (this.dragMode === 'orbit') {
        this.target.bearing = (this.target.bearing + dx * 0.28 + 360) % 360;
        this.target.tilt = THREE.MathUtils.clamp(this.target.tilt + dy * 0.24, CAMERA_LIMITS.minTilt, CAMERA_LIMITS.maxTilt);
      }
    };

    const onPointerUp = (e: PointerEvent): void => {
      const wasClick = this.dragMode === 'pan' && this.dragDist < 6;
      this.dragMode = 'none';
      if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
      if (wasClick) this.onClick?.(e.clientX, e.clientY);
    };

    const onWheel = (e: WheelEvent): void => {
      e.preventDefault();
      const factor = Math.exp(e.deltaY * 0.0012);
      this.target.distance = THREE.MathUtils.clamp(this.target.distance * factor, CAMERA_LIMITS.minDistance, CAMERA_LIMITS.maxDistance);
    };

    const onContext = (e: MouseEvent): void => e.preventDefault();

    const onKeyDown = (e: KeyboardEvent): void => {
      if ((e.target as HTMLElement | null)?.tagName === 'INPUT') return;
      this.keys.add(e.key.toLowerCase());
    };
    const onKeyUp = (e: KeyboardEvent): void => {
      this.keys.delete(e.key.toLowerCase());
    };

    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', onPointerUp);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.addEventListener('contextmenu', onContext);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    this.listeners.push(() => {
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('wheel', onWheel);
      canvas.removeEventListener('contextmenu', onContext);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    });
  }

  setView(view: CameraView, instant = false): void {
    this.followTarget = null;
    this.target = {
      x: view.x,
      y: view.y,
      h: view.h ?? 3,
      distance: THREE.MathUtils.clamp(view.distance, CAMERA_LIMITS.minDistance, CAMERA_LIMITS.maxDistance),
      tilt: THREE.MathUtils.clamp(view.tilt, CAMERA_LIMITS.minTilt, CAMERA_LIMITS.maxTilt),
      bearing: ((view.bearing % 360) + 360) % 360,
    };
    this.clampTarget();
    if (instant) {
      this.cur = { ...this.target };
      this.apply();
    }
  }

  follow(getter: (() => { x: number; y: number; h?: number } | null) | null, distance = 115): void {
    this.followTarget = getter;
    if (getter) {
      this.target.distance = THREE.MathUtils.clamp(distance, 45, 320);
      this.target.tilt = THREE.MathUtils.clamp(this.target.tilt, 44, 58);
    }
  }

  get isFollowing(): boolean {
    return this.followTarget !== null;
  }

  view(): Required<CameraView> {
    return { ...this.cur };
  }

  settled(): boolean {
    const dPos = Math.hypot(this.cur.x - this.target.x, this.cur.y - this.target.y);
    const dDist = Math.abs(this.cur.distance - this.target.distance);
    const dTilt = Math.abs(this.cur.tilt - this.target.tilt);
    let dBear = Math.abs(this.cur.bearing - this.target.bearing) % 360;
    if (dBear > 180) dBear = 360 - dBear;
    return dPos < 2 && dDist < 3 && dTilt < 0.4 && dBear < 0.5;
  }

  update(dt: number): void {
    const step = Math.min(0.1, Math.max(0.001, dt));
    // Keyboard controls: WASD pan, Q/E orbit, R/V tilt, Z/X zoom
    const panSpeed = this.target.distance * 0.72 * step;
    const rad = this.target.bearing * DEG;
    const rightX = Math.cos(rad);
    const rightY = -Math.sin(rad);
    const fwdX = Math.sin(rad);
    const fwdY = Math.cos(rad);
    let moved = false;
    if (this.keys.has('w') || this.keys.has('arrowup')) {
      this.target.x += fwdX * panSpeed;
      this.target.y += fwdY * panSpeed;
      moved = true;
    }
    if (this.keys.has('s') || this.keys.has('arrowdown')) {
      this.target.x -= fwdX * panSpeed;
      this.target.y -= fwdY * panSpeed;
      moved = true;
    }
    if (this.keys.has('d') || this.keys.has('arrowright')) {
      this.target.x += rightX * panSpeed;
      this.target.y += rightY * panSpeed;
      moved = true;
    }
    if (this.keys.has('a') || this.keys.has('arrowleft')) {
      this.target.x -= rightX * panSpeed;
      this.target.y -= rightY * panSpeed;
      moved = true;
    }
    if (moved) this.followTarget = null;
    if (this.keys.has('q')) this.target.bearing = (this.target.bearing - 60 * step + 360) % 360;
    if (this.keys.has('e')) this.target.bearing = (this.target.bearing + 60 * step) % 360;
    if (this.keys.has('r')) this.target.tilt = THREE.MathUtils.clamp(this.target.tilt + 35 * step, CAMERA_LIMITS.minTilt, CAMERA_LIMITS.maxTilt);
    if (this.keys.has('v')) this.target.tilt = THREE.MathUtils.clamp(this.target.tilt - 35 * step, CAMERA_LIMITS.minTilt, CAMERA_LIMITS.maxTilt);
    if (this.keys.has('z')) this.target.distance = THREE.MathUtils.clamp(this.target.distance * Math.exp(-1.2 * step), CAMERA_LIMITS.minDistance, CAMERA_LIMITS.maxDistance);
    if (this.keys.has('x')) this.target.distance = THREE.MathUtils.clamp(this.target.distance * Math.exp(1.2 * step), CAMERA_LIMITS.minDistance, CAMERA_LIMITS.maxDistance);

    if (this.followTarget) {
      const pos = this.followTarget();
      if (pos) {
        this.target.x = pos.x;
        this.target.y = pos.y;
        this.target.h = pos.h ?? 2;
      } else {
        this.followTarget = null;
      }
    }

    this.clampTarget();
    const k = 1 - Math.exp(-step * 9);
    this.cur.x += (this.target.x - this.cur.x) * k;
    this.cur.y += (this.target.y - this.cur.y) * k;
    this.cur.h += (this.target.h - this.cur.h) * k;
    this.cur.distance += (this.target.distance - this.cur.distance) * k;
    this.cur.tilt += (this.target.tilt - this.cur.tilt) * k;
    let db = ((this.target.bearing - this.cur.bearing + 540) % 360) - 180;
    this.cur.bearing = (this.cur.bearing + db * k + 360) % 360;
    this.apply();
  }

  private clampTarget(): void {
    this.target.x = THREE.MathUtils.clamp(this.target.x, this.area.west, this.area.east);
    this.target.y = THREE.MathUtils.clamp(this.target.y, this.area.south, this.area.north);
  }

  private apply(): void {
    placeCamera(this.camera, this.cur);
  }

  dispose(): void {
    for (const off of this.listeners) off();
  }
}
