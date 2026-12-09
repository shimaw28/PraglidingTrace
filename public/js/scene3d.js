// 3D Flight Trajectory & Terrain Viewer (Three.js)
import * as THREE from 'https://esm.sh/three@0.170.0';
import { OrbitControls } from 'https://esm.sh/three@0.170.0/examples/jsm/controls/OrbitControls.js';

function varioToColor(vario) {
  // -3 m/s (blue) -> 0 (yellow-green) -> +3 m/s (red/orange)
  const c = new THREE.Color();
  const clamped = Math.max(-3.5, Math.min(3.5, vario));
  if (clamped >= 0) {
    const t = clamped / 3.5;
    // yellow (#eab308) -> orange (#f97316) -> bright red (#ef4444)
    c.setHSL(0.14 * (1 - t), 0.95, 0.52);
  } else {
    const t = -clamped / 3.5;
    // cyan-green -> deep blue
    c.setHSL(0.48 + 0.16 * t, 0.85, 0.52 - 0.12 * t);
  }
  return c;
}

export class FlightScene3D {
  constructor(container) {
    this.container = container;
    this.cameraMode = 'orbit'; // 'orbit' | 'chase' | 'top'
    this.flight = null;
    this.terrain = null;
    this.baseAlt = 0;

    this.scene = new THREE.Scene();
    this.scene.background = this._createSkyTexture();
    this.scene.fog = new THREE.FogExp2(0xc7e4fa, 0.000075);

    const w = container.clientWidth || 640;
    const h = container.clientHeight || 400;
    this.camera = new THREE.PerspectiveCamera(50, w / h, 2, 25000);
    this.camera.position.set(600, 700, 900);

    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.renderer.setSize(w, h);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    container.appendChild(this.renderer.domElement);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.maxPolarAngle = Math.PI * 0.49;

    // Lighting (bright clear-sky daylight)
    const hemi = new THREE.HemisphereLight(0xe0f2fe, 0x475569, 1.15);
    this.scene.add(hemi);
    const sun = new THREE.DirectionalLight(0xfffbeb, 1.35);
    sun.position.set(900, 1800, 700);
    this.scene.add(sun);

    this.worldGroup = new THREE.Group();
    this.scene.add(this.worldGroup);

    // Glider marker group
    this.gliderGroup = this._createGliderMesh();
    this.scene.add(this.gliderGroup);

    // Drop line from glider to ground
    const dropGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(0, 100, 0),
    ]);
    const dropMat = new THREE.LineBasicMaterial({ color: 0xf97316, transparent: true, opacity: 0.75 });
    this.dropLine = new THREE.Line(dropGeo, dropMat);
    this.scene.add(this.dropLine);

    this._onResize = () => this.resize();
    window.addEventListener('resize', this._onResize);

    this._animate = this._animate.bind(this);
    this._raf = requestAnimationFrame(this._animate);
  }

  _createSkyTexture() {
    const canvas = document.createElement('canvas');
    canvas.width = 4;
    canvas.height = 512;
    const ctx = canvas.getContext('2d');
    const grad = ctx.createLinearGradient(0, 0, 0, 512);
    grad.addColorStop(0.0, '#2563eb');   // zenith clear blue
    grad.addColorStop(0.45, '#60a5fa');  // mid sky
    grad.addColorStop(0.78, '#bae6fd');  // pale sky near horizon
    grad.addColorStop(1.0, '#e0f2fe');   // bright horizon
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 4, 512);
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  _createGliderMesh() {
    const group = new THREE.Group();

    // Wing canopy (curved arc)
    const wingShape = new THREE.Shape();
    wingShape.moveTo(-16, 0);
    wingShape.quadraticCurveTo(0, 6, 16, 0);
    wingShape.quadraticCurveTo(0, 2, -16, 0);

    const wingGeo = new THREE.ExtrudeGeometry(wingShape, {
      depth: 7,
      bevelEnabled: false,
    });
    wingGeo.translate(0, 0, -3.5);
    const wingMat = new THREE.MeshStandardMaterial({
      color: 0xff6b00,
      emissive: 0x7c2d12,
      roughness: 0.35,
      side: THREE.DoubleSide,
    });
    const wing = new THREE.Mesh(wingGeo, wingMat);
    wing.position.set(0, 8, 0);
    group.add(wing);

    // Pilot harness sphere
    const pilotGeo = new THREE.SphereGeometry(3.2, 12, 12);
    const pilotMat = new THREE.MeshStandardMaterial({ color: 0xf8fafc, emissive: 0x38bdf8, emissiveIntensity: 0.3 });
    const pilot = new THREE.Mesh(pilotGeo, pilotMat);
    pilot.position.set(0, 0, 0);
    group.add(pilot);

    // Forward direction arrow
    const dirGeo = new THREE.ConeGeometry(2.5, 10, 8);
    dirGeo.rotateX(-Math.PI / 2);
    const dirMat = new THREE.MeshBasicMaterial({ color: 0x38bdf8 });
    const dirCone = new THREE.Mesh(dirGeo, dirMat);
    dirCone.position.set(0, 2, -12);
    group.add(dirCone);

    return group;
  }

  // Coordinate mapping: Three.js X = East (p.x), Y = Altitude - baseAlt, Z = -North (-p.y)
  _toVec3(x, y, alt) {
    return new THREE.Vector3(x, alt - this.baseAlt, -y);
  }

  setFlight(flight, terrain) {
    this.flight = flight;
    this.terrain = terrain;

    // Clear previous world
    while (this.worldGroup.children.length > 0) {
      const child = this.worldGroup.children.pop();
      child.geometry?.dispose?.();
      if (child.material) {
        if (Array.isArray(child.material)) child.material.forEach((m) => m.dispose());
        else child.material.dispose();
      }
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
      tex.anisotropy = 4;

      const mat = new THREE.MeshStandardMaterial({
        map: tex,
        roughness: 0.92,
        metalness: 0.04,
      });

      const mesh = new THREE.Mesh(geo, mat);
      mesh.position.set(cx, 0, cz);
      this.worldGroup.add(mesh);
    } else {
      const grid = new THREE.GridHelper(3000, 30, 0x334155, 0x1e293b);
      this.worldGroup.add(grid);
    }

    // 2. 3D Trajectory Line colored by vario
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

      const c = varioToColor(p.vario);
      colors[i * 3] = c.r;
      colors[i * 3 + 1] = c.g;
      colors[i * 3 + 2] = c.b;

      const gndAlt = p.gnd != null ? p.gnd + 3 : this.baseAlt + 2;
      const sv = this._toVec3(p.x, p.y, gndAlt);
      shadowPositions[i * 3] = sv.x;
      shadowPositions[i * 3 + 1] = sv.y;
      shadowPositions[i * 3 + 2] = sv.z;
    }

    const trackGeo = new THREE.BufferGeometry();
    trackGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    trackGeo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    const trackMat = new THREE.LineBasicMaterial({ vertexColors: true, linewidth: 2 });
    const trackLine = new THREE.Line(trackGeo, trackMat);
    this.worldGroup.add(trackLine);

    // 3. Ground shadow track
    const shadowGeo = new THREE.BufferGeometry();
    shadowGeo.setAttribute('position', new THREE.BufferAttribute(shadowPositions, 3));
    const shadowMat = new THREE.LineBasicMaterial({
      color: 0x0f172a,
      transparent: true,
      opacity: 0.55,
    });
    const shadowLine = new THREE.Line(shadowGeo, shadowMat);
    this.worldGroup.add(shadowLine);

    // Fit camera to flight center
    const midAlt = (flight.bounds.minAlt + flight.bounds.maxAlt) / 2 - this.baseAlt;
    this.controls.target.set(0, midAlt, 0);
    this.camera.position.set(700, midAlt + 550, 950);
    this.controls.update();
  }

  setCameraMode(mode) {
    this.cameraMode = mode;
    this.controls.enabled = mode === 'orbit';
  }

  updateGlider(point) {
    if (!point || !this.flight) return;
    const pos = this._toVec3(point.x, point.y, point.alt);
    this.gliderGroup.position.copy(pos);

    // Yaw (heading: 0=North=-Z, 90=East=+X), Pitch, & Bank angle (roll)
    const yaw = -(point.heading * Math.PI) / 180;
    const pitch = ((point.pitchAngle || 0) * Math.PI) / 180;
    const roll = -(point.bankAngle * Math.PI) / 180;
    this.gliderGroup.rotation.order = 'YXZ';
    this.gliderGroup.rotation.set(pitch, yaw, roll);

    // Update drop line to ground
    const gndAlt = point.gnd != null ? point.gnd : this.baseAlt;
    const gndPos = this._toVec3(point.x, point.y, gndAlt);
    const attr = this.dropLine.geometry.attributes.position;
    attr.setXYZ(0, pos.x, pos.y, pos.z);
    attr.setXYZ(1, gndPos.x, gndPos.y, gndPos.z);
    attr.needsUpdate = true;

    if (this.cameraMode === 'chase') {
      const headRad = (point.heading * Math.PI) / 180;
      const dist = 190;
      const behindX = pos.x - Math.sin(headRad) * dist;
      const behindZ = pos.z + Math.cos(headRad) * dist;
      const desired = new THREE.Vector3(behindX, pos.y + 85, behindZ);
      this.camera.position.lerp(desired, 0.12);
      this.controls.target.lerp(pos, 0.2);
      this.camera.lookAt(this.controls.target);
    } else if (this.cameraMode === 'top') {
      const desired = new THREE.Vector3(pos.x, pos.y + 750, pos.z + 20);
      this.camera.position.lerp(desired, 0.15);
      this.controls.target.lerp(pos, 0.2);
      this.camera.lookAt(this.controls.target);
    }
  }

  resize() {
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    if (w > 0 && h > 0) {
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(w, h);
    }
  }

  _animate() {
    this._raf = requestAnimationFrame(this._animate);
    if (this.cameraMode === 'orbit') {
      this.controls.update();
    }
    this.renderer.render(this.scene, this.camera);
  }
}
