// 3D Flight Trajectory & Terrain Viewer (Three.js)
// Supports Orbit / Chase / FPV / Top cameras, track color modes (Vario / Speed / AGL / G-Force),
// Ridge-soaring Trail Focus (dims overlapping full track & highlights active window), 3D Wind Arrow &ResizeObserver.

import * as THREE from 'https://esm.sh/three@0.170.0';
import { OrbitControls } from 'https://esm.sh/three@0.170.0/examples/jsm/controls/OrbitControls.js';
import { sampleImuAtVideoTime } from './imuAnalyzer.js';

function varioToColor(vario) {
  const c = new THREE.Color();
  const clamped = Math.max(-3.5, Math.min(3.5, vario));
  if (clamped >= 0) {
    const t = clamped / 3.5;
    c.setHSL(0.14 * (1 - t), 0.95, 0.52);
  } else {
    const t = -clamped / 3.5;
    c.setHSL(0.48 + 0.16 * t, 0.85, 0.52 - 0.12 * t);
  }
  return c;
}

function speedToColor(speedKmh) {
  const c = new THREE.Color();
  const t = Math.max(0, Math.min(1, (speedKmh - 15) / 38)); // 15..53 km/h
  // Blue (0.62) -> Cyan -> Green -> Yellow -> Red (0.0)
  c.setHSL(0.62 * (1 - t), 0.92, 0.52);
  return c;
}

function aglToColor(agl) {
  const c = new THREE.Color();
  if (agl == null) {
    c.setHex(0xf97316);
    return c;
  }
  const t = Math.max(0, Math.min(1, agl / 250)); // 0..250m AGL
  // Low AGL = red/orange (0.02), high AGL = sky cyan/green (0.48)
  c.setHSL(0.02 + 0.46 * t, 0.9, 0.52);
  return c;
}

function gForceToColor(g) {
  const c = new THREE.Color();
  // 0.6G (cyan 0.52) -> 1.0G (emerald 0.34) -> 1.8G+ (magenta/red 0.96)
  if (g <= 1.05) {
    const t = Math.max(0, Math.min(1, (g - 0.6) / 0.45));
    c.setHSL(0.54 - 0.2 * t, 0.88, 0.52);
  } else {
    const t = Math.max(0, Math.min(1, (g - 1.05) / 0.75));
    c.setHSL(0.14 * (1 - t), 0.96, 0.53);
  }
  return c;
}

export class FlightScene3D {
  constructor(container) {
    this.container = container;
    this.cameraMode = 'orbit'; // 'orbit' | 'chase' | 'fpv' | 'top'
    this.colorMode = 'vario';  // 'vario' | 'speed' | 'agl' | 'gforce'
    this.trailFocus = true;    // Dims full overlapping ridge passes & highlights +-45s window
    this.flight = null;
    this.terrain = null;
    this.imu = null;
    this.videoOffsetSec = 0;
    this.baseAlt = 0;
    this.currentPoint = null;

    this.trackLine = null;
    this.activeTrailGeo = null;
    this.activeTrailLine = null;
    this.windGroup = null;
    this.markersGroup = null;

    this.scene = new THREE.Scene();
    this.scene.background = this._createSkyTexture();
    this.scene.fog = new THREE.FogExp2(0xc7e4fa, 0.000065);

    const w = container.clientWidth || 640;
    const h = container.clientHeight || 400;
    this.camera = new THREE.PerspectiveCamera(52, w / h, 1.5, 28000);
    this.camera.position.set(600, 700, 900);

    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.renderer.setSize(w, h);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    container.appendChild(this.renderer.domElement);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.maxPolarAngle = Math.PI * 0.495;
    this.controls.minDistance = 25;
    this.controls.maxDistance = 12000;

    const hemi = new THREE.HemisphereLight(0xe0f2fe, 0x475569, 1.18);
    this.scene.add(hemi);
    const sun = new THREE.DirectionalLight(0xfffbeb, 1.35);
    sun.position.set(900, 1800, 700);
    this.scene.add(sun);

    this.worldGroup = new THREE.Group();
    this.scene.add(this.worldGroup);

    this.gliderGroup = this._createGliderMesh();
    this.scene.add(this.gliderGroup);

    // Drop line from glider to ground
    const dropGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(0, 100, 0),
    ]);
    const dropMat = new THREE.LineBasicMaterial({ color: 0xf97316, transparent: true, opacity: 0.8 });
    this.dropLine = new THREE.Line(dropGeo, dropMat);
    this.scene.add(this.dropLine);

    // Ground target ring beneath glider
    const ringGeo = new THREE.RingGeometry(6, 10, 24);
    ringGeo.rotateX(-Math.PI / 2);
    const ringMat = new THREE.MeshBasicMaterial({
      color: 0xf97316,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.7,
    });
    this.groundRing = new THREE.Mesh(ringGeo, ringMat);
    this.scene.add(this.groundRing);

    this._onResize = () => this.resize();
    window.addEventListener('resize', this._onResize);
    if (typeof ResizeObserver !== 'undefined') {
      this._ro = new ResizeObserver(() => this.resize());
      this._ro.observe(container);
    }

    this._animate = this._animate.bind(this);
    this._raf = requestAnimationFrame(this._animate);
  }

  _createSkyTexture() {
    const canvas = document.createElement('canvas');
    canvas.width = 4;
    canvas.height = 512;
    const ctx = canvas.getContext('2d');
    const grad = ctx.createLinearGradient(0, 0, 0, 512);
    grad.addColorStop(0.0, '#1d4ed8');
    grad.addColorStop(0.45, '#60a5fa');
    grad.addColorStop(0.78, '#bae6fd');
    grad.addColorStop(1.0, '#e0f2fe');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 4, 512);
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  _createGliderMesh() {
    const group = new THREE.Group();

    const wingShape = new THREE.Shape();
    wingShape.moveTo(-16, 0);
    wingShape.quadraticCurveTo(0, 6.5, 16, 0);
    wingShape.quadraticCurveTo(0, 2.2, -16, 0);

    const wingGeo = new THREE.ExtrudeGeometry(wingShape, {
      depth: 7,
      bevelEnabled: false,
    });
    wingGeo.translate(0, 0, -3.5);
    const wingMat = new THREE.MeshStandardMaterial({
      color: 0xff6b00,
      emissive: 0x9a3412,
      roughness: 0.32,
      side: THREE.DoubleSide,
    });
    const wing = new THREE.Mesh(wingGeo, wingMat);
    wing.position.set(0, 8.5, 0);
    group.add(wing);

    // Suspension lines hint
    const lineMat = new THREE.LineBasicMaterial({ color: 0xe2e8f0, transparent: true, opacity: 0.55 });
    const lineGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(-12, 9, 0),
      new THREE.Vector3(0, 0.5, 0),
      new THREE.Vector3(12, 9, 0),
    ]);
    group.add(new THREE.Line(lineGeo, lineMat));

    const pilotGeo = new THREE.SphereGeometry(3.0, 12, 12);
    const pilotMat = new THREE.MeshStandardMaterial({
      color: 0xf8fafc,
      emissive: 0x38bdf8,
      emissiveIntensity: 0.35,
    });
    const pilot = new THREE.Mesh(pilotGeo, pilotMat);
    pilot.position.set(0, 0, 0);
    group.add(pilot);

    const dirGeo = new THREE.ConeGeometry(2.5, 10, 8);
    dirGeo.rotateX(-Math.PI / 2);
    const dirMat = new THREE.MeshBasicMaterial({ color: 0x38bdf8 });
    const dirCone = new THREE.Mesh(dirGeo, dirMat);
    dirCone.position.set(0, 2, -12);
    group.add(dirCone);

    return group;
  }

  _createBeaconPin(colorHex, posVec3) {
    const g = new THREE.Group();
    const poleGeo = new THREE.CylinderGeometry(1.4, 1.4, 34, 8);
    const poleMat = new THREE.MeshBasicMaterial({ color: colorHex });
    const pole = new THREE.Mesh(poleGeo, poleMat);
    pole.position.y = 17;
    g.add(pole);

    const headGeo = new THREE.SphereGeometry(6.5, 12, 12);
    const headMat = new THREE.MeshStandardMaterial({
      color: colorHex,
      emissive: colorHex,
      emissiveIntensity: 0.45,
    });
    const head = new THREE.Mesh(headGeo, headMat);
    head.position.y = 36;
    g.add(head);

    g.position.copy(posVec3);
    return g;
  }

  _createWindIndicator(flight) {
    if (!flight.wind) return null;
    const group = new THREE.Group();
    // Meteorological fromDeg -> blows TOWARD toDeg = fromDeg + 180
    const toRad = ((flight.wind.toDeg || (flight.wind.fromDeg + 180) % 360) * Math.PI) / 180;
    const dir = new THREE.Vector3(Math.sin(toRad), 0, -Math.cos(toRad)).normalize();

    const launchPt = flight.points[0];
    const anchor = this._toVec3(launchPt.x, launchPt.y, flight.bounds.maxAlt + 95);
    const arrowLen = Math.max(90, Math.min(260, flight.wind.speedKmh * 11));
    const arrow = new THREE.ArrowHelper(dir, anchor, arrowLen, 0x38bdf8, 36, 22);
    group.add(arrow);
    return group;
  }

  _toVec3(x, y, alt) {
    return new THREE.Vector3(x, alt - this.baseAlt, -y);
  }

  setImuData(imu, videoOffsetSec = 0) {
    this.imu = imu;
    this.videoOffsetSec = videoOffsetSec;
    if (this.colorMode === 'gforce' && this.flight) {
      this._updateTrackColors();
    }
  }

  setVideoOffset(videoOffsetSec) {
    this.videoOffsetSec = videoOffsetSec;
    if (this.colorMode === 'gforce' && this.flight) {
      this._updateTrackColors();
    }
  }

  setColorMode(mode) {
    this.colorMode = mode;
    if (this.flight) {
      this._updateTrackColors();
      if (this.currentPoint) this._updateActiveTrail(this.currentPoint.t);
    }
  }

  setTrailFocus(enabled) {
    this.trailFocus = Boolean(enabled);
    if (this.trackLine) {
      this.trackLine.material.opacity = this.trailFocus ? 0.28 : 0.92;
      this.trackLine.material.transparent = true;
      this.trackLine.material.needsUpdate = true;
    }
    if (this.activeTrailLine) {
      this.activeTrailLine.visible = this.trailFocus;
      if (this.trailFocus && this.currentPoint) {
        this._updateActiveTrail(this.currentPoint.t);
      }
    }
  }

  focusOnGlider() {
    if (!this.currentPoint || !this.flight) return;
    const pos = this._toVec3(this.currentPoint.x, this.currentPoint.y, this.currentPoint.alt);
    const offset = this.camera.position.clone().sub(this.controls.target);
    const dist = offset.length();
    if (dist > 1400 || dist < 40) {
      offset.normalize().multiplyScalar(420);
      offset.y = Math.max(140, offset.y);
    }
    this.controls.target.copy(pos);
    this.camera.position.copy(pos).add(offset);
    this.controls.update();
  }

  _pointToColor(p) {
    if (this.colorMode === 'speed') return speedToColor(p.speedKmh);
    if (this.colorMode === 'agl') return aglToColor(p.agl);
    if (this.colorMode === 'gforce') {
      if (this.imu) {
        const s = sampleImuAtVideoTime(this.imu, p.t + this.videoOffsetSec);
        if (s) return gForceToColor(s.g);
      }
      return gForceToColor(p.estGLoad || 1.0);
    }
    return varioToColor(p.vario);
  }

  _updateTrackColors() {
    if (!this.trackLine || !this.flight) return;
    const pts = this.flight.points;
    const colorAttr = this.trackLine.geometry.getAttribute('color');
    if (!colorAttr) return;
    for (let i = 0; i < pts.length; i++) {
      const c = this._pointToColor(pts[i]);
      colorAttr.setXYZ(i, c.r, c.g, c.b);
    }
    colorAttr.needsUpdate = true;
  }

  setFlight(flight, terrain) {
    this.flight = flight;
    this.terrain = terrain;

    while (this.worldGroup.children.length > 0) {
      const child = this.worldGroup.children.pop();
      child.traverse?.((node) => {
        node.geometry?.dispose?.();
        if (node.material) {
          if (Array.isArray(node.material)) node.material.forEach((m) => m.dispose?.());
          else node.material.dispose?.();
        }
      });
    }

    this.baseAlt = terrain ? terrain.meshMinElev : flight.bounds.minAlt - 100;

    // 1. Terrain mesh
    if (terrain) {
      const width = terrain.eastX - terrain.westX;
      const height = terrain.northY - terrain.southY;
      const geo = new THREE.PlaneGeometry(width, height, terrain.segX, terrain.segY);
      geo.rotateX(-Math.PI / 2);

      const pos = geo.attributes.position;
      const cx = (terrain.westX + terrain.eastX) / 2;
      const cz = -((terrain.northY + terrain.southY) / 2);

      for (let i = 0; i < pos.count; i++) {
        pos.setY(i, terrain.elevations[i] - this.baseAlt);
      }
      geo.computeVertexNormals();

      const tex = new THREE.CanvasTexture(terrain.satCanvas);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.generateMipmaps = true;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      tex.magFilter = THREE.LinearFilter;
      tex.anisotropy = Math.min(16, this.renderer.capabilities.getMaxAnisotropy?.() || 8);

      const mat = new THREE.MeshStandardMaterial({
        map: tex,
        roughness: 0.9,
        metalness: 0.03,
      });

      this.terrainTexture = tex;
      const mesh = new THREE.Mesh(geo, mat);
      mesh.position.set(cx, 0, cz);
      this.worldGroup.add(mesh);
    } else {
      this.terrainTexture = null;
      const grid = new THREE.GridHelper(3000, 30, 0x334155, 0x1e293b);
      this.worldGroup.add(grid);
    }

    // 2. Full 3D Trajectory Line
    const pts = flight.points;
    const positions = new Float32Array(pts.length * 3);
    const colors = new Float32Array(pts.length * 3);
    const shadowPositions = new Float32Array(pts.length * 3);

    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      const v = this._toVec3(p.x, p.y, p.alt);
      positions[i * 3] = v.x;
      positions[i * 3 + 1] = v.y;
      positions[i * 3 + 2] = v.z;

      const c = this._pointToColor(p);
      colors[i * 3] = c.r;
      colors[i * 3 + 1] = c.g;
      colors[i * 3 + 2] = c.b;

      const gndAlt = p.gnd != null ? p.gnd + 2.5 : this.baseAlt + 2;
      const sv = this._toVec3(p.x, p.y, gndAlt);
      shadowPositions[i * 3] = sv.x;
      shadowPositions[i * 3 + 1] = sv.y;
      shadowPositions[i * 3 + 2] = sv.z;
    }

    const trackGeo = new THREE.BufferGeometry();
    trackGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    trackGeo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    const trackMat = new THREE.LineBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: this.trailFocus ? 0.28 : 0.92,
    });
    this.trackLine = new THREE.Line(trackGeo, trackMat);
    this.worldGroup.add(this.trackLine);

    // 3. Active window highlighted trail (+-50s around current glider position)
    const maxWindowPts = 240;
    this.activeTrailGeo = new THREE.BufferGeometry();
    this.activeTrailGeo.setAttribute(
      'position',
      new THREE.BufferAttribute(new Float32Array(maxWindowPts * 3), 3)
    );
    this.activeTrailGeo.setAttribute(
      'color',
      new THREE.BufferAttribute(new Float32Array(maxWindowPts * 3), 3)
    );
    this.activeTrailGeo.setDrawRange(0, 0);
    const activeMat = new THREE.LineBasicMaterial({
      vertexColors: true,
    });
    this.activeTrailLine = new THREE.Line(this.activeTrailGeo, activeMat);
    this.activeTrailLine.visible = this.trailFocus;
    this.worldGroup.add(this.activeTrailLine);

    // 4. Ground shadow track
    const shadowGeo = new THREE.BufferGeometry();
    shadowGeo.setAttribute('position', new THREE.BufferAttribute(shadowPositions, 3));
    const shadowMat = new THREE.LineBasicMaterial({
      color: 0x0f172a,
      transparent: true,
      opacity: 0.45,
    });
    this.worldGroup.add(new THREE.Line(shadowGeo, shadowMat));

    // 5. Launch (Green) & Landing (Sky Blue) 3D Pins + 3D Wind Arrow
    const launchPt = pts[0];
    const landPt = pts[pts.length - 1];
    this.worldGroup.add(
      this._createBeaconPin(0x22c55e, this._toVec3(launchPt.x, launchPt.y, launchPt.gnd ?? launchPt.alt))
    );
    this.worldGroup.add(
      this._createBeaconPin(0x38bdf8, this._toVec3(landPt.x, landPt.y, landPt.gnd ?? landPt.alt))
    );

    const windArrow = this._createWindIndicator(flight);
    if (windArrow) this.worldGroup.add(windArrow);

    // Fit camera nicely
    const midAlt = (flight.bounds.minAlt + flight.bounds.maxAlt) / 2 - this.baseAlt;
    this.controls.target.set(0, midAlt, 0);
    this.camera.position.set(680, midAlt + 520, 900);
    this.controls.update();
    this.resize();
  }

  _updateActiveTrail(centerT) {
    if (!this.trailFocus || !this.activeTrailGeo || !this.flight) return;
    const pts = this.flight.points;
    const winPast = 65;
    const winFuture = 20;
    const posAttr = this.activeTrailGeo.getAttribute('position');
    const colAttr = this.activeTrailGeo.getAttribute('color');
    const maxPts = posAttr.count;

    // Binary search start index
    let lo = 0;
    let hi = pts.length - 1;
    const tStart = centerT - winPast;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pts[mid].t < tStart) lo = mid + 1;
      else hi = mid;
    }

    let count = 0;
    for (let i = lo; i < pts.length && count < maxPts; i++) {
      const p = pts[i];
      if (p.t > centerT + winFuture) break;
      const v = this._toVec3(p.x, p.y, p.alt + 0.6); // slight lift to prevent z-fighting
      posAttr.setXYZ(count, v.x, v.y, v.z);
      const c = this._pointToColor(p);
      // Future path slightly cooler/lighter than recent flown trail
      if (p.t > centerT) {
        colAttr.setXYZ(count, Math.min(1, c.r * 0.7 + 0.3), Math.min(1, c.g * 0.7 + 0.3), Math.min(1, c.b * 0.7 + 0.3));
      } else {
        colAttr.setXYZ(count, c.r, c.g, c.b);
      }
      count++;
    }
    posAttr.needsUpdate = true;
    colAttr.needsUpdate = true;
    this.activeTrailGeo.setDrawRange(0, count);
  }

  setCameraMode(mode) {
    this.cameraMode = mode;
    this.controls.enabled = mode === 'orbit';
    this.gliderGroup.visible = mode !== 'fpv';
    if (this.currentPoint) {
      this.updateGlider(this.currentPoint, true);
    }
  }

  updateGlider(point, snapCamera = false) {
    if (!point || !this.flight) return;
    this.currentPoint = point;
    const pos = this._toVec3(point.x, point.y, point.alt);
    this.gliderGroup.position.copy(pos);

    const yaw = -(point.heading * Math.PI) / 180;
    const pitch = ((point.pitchAngle || 0) * Math.PI) / 180;
    const roll = -(point.bankAngle * Math.PI) / 180;
    this.gliderGroup.rotation.order = 'YXZ';
    this.gliderGroup.rotation.set(pitch, yaw, roll);

    const gndAlt = point.gnd != null ? point.gnd : this.baseAlt;
    const gndPos = this._toVec3(point.x, point.y, gndAlt);
    const attr = this.dropLine.geometry.attributes.position;
    attr.setXYZ(0, pos.x, pos.y, pos.z);
    attr.setXYZ(1, gndPos.x, gndPos.y, gndPos.z);
    attr.needsUpdate = true;

    this.groundRing.position.set(gndPos.x, gndPos.y + 1.2, gndPos.z);

    if (this.trailFocus) {
      this._updateActiveTrail(point.t);
    }

    const headRad = (point.heading * Math.PI) / 180;
    const lerpAlpha = snapCamera ? 1.0 : 0.14;

    if (this.cameraMode === 'chase') {
      const dist = 175;
      const behindX = pos.x - Math.sin(headRad) * dist;
      const behindZ = pos.z + Math.cos(headRad) * dist;
      const desired = new THREE.Vector3(behindX, pos.y + 72, behindZ);
      this.camera.position.lerp(desired, lerpAlpha);
      this.controls.target.lerp(pos, snapCamera ? 1.0 : 0.22);
      this.camera.up.set(0, 1, 0);
      this.camera.lookAt(this.controls.target);
    } else if (this.cameraMode === 'fpv') {
      // Pilot cockpit first-person perspective looking forward along flight vector
      const eye = new THREE.Vector3(pos.x, pos.y + 3.5, pos.z);
      const lookDist = 240;
      const lookTarget = new THREE.Vector3(
        pos.x + Math.sin(headRad) * lookDist,
        pos.y + Math.tan(pitch) * lookDist * 0.65 - 12,
        pos.z - Math.cos(headRad) * lookDist
      );
      this.camera.position.copy(eye);
      this.controls.target.lerp(lookTarget, snapCamera ? 1.0 : 0.25);
      this.camera.up.set(0, 1, 0);
      this.camera.lookAt(this.controls.target);
    } else if (this.cameraMode === 'top') {
      const desired = new THREE.Vector3(pos.x, pos.y + 820, pos.z + 4);
      this.camera.position.lerp(desired, lerpAlpha);
      this.controls.target.lerp(pos, snapCamera ? 1.0 : 0.25);
      this.camera.up.set(0, 0, -1); // North-up on top-down map!
      this.camera.lookAt(this.controls.target);
    } else {
      this.camera.up.set(0, 1, 0);
    }
  }

  refreshTerrainTexture() {
    if (this.terrainTexture) {
      this.terrainTexture.needsUpdate = true;
    }
  }

  resize() {
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    if (w > 4 && h > 4) {
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(w, h);
    }
  }

  _animate() {
    this._raf = requestAnimationFrame(this._animate);
    if (this.container.clientWidth <= 4 || this.container.clientHeight <= 4) return;
    if (this.cameraMode === 'orbit') {
      this.controls.update();
    }
    this.renderer.render(this.scene, this.camera);
  }
}
