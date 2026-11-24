import {
  BufferAttribute, BufferGeometry, Color, DirectionalLight, EdgesGeometry, GridHelper,
  HemisphereLight, LineBasicMaterial, LineSegments, Mesh, MeshStandardMaterial,
  PerspectiveCamera, Raycaster, Scene, Vector2, Vector3, WebGLRenderer,
} from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { Theme } from '../../vendor/svg-sketcher/src/theme/themes';
import type { ModelMesh } from './modelProtocol';

export function createViewport(host: HTMLElement, initialTheme: Theme, onSelect: (face: number | undefined) => void) {
  let theme = initialTheme;
  let selected = false;
  const renderer = new WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.domElement.setAttribute('aria-label', '3D model viewport');
  host.append(renderer.domElement);

  const scene = new Scene();
  scene.background = new Color(theme.canvas.background);
  const camera = new PerspectiveCamera(35, 1, 0.01, 10_000);
  camera.up.set(0, 0, 1);
  const controls = new OrbitControls(camera, renderer.domElement);
  const light = new DirectionalLight(0xffffff, 3.2);
  light.position.set(-35, -80, 115);
  scene.add(light, new HemisphereLight(0xf4f9ff, 0x8296aa, 2.15));

  const material = new MeshStandardMaterial({ color: 0x8eb3d4, roughness: 0.62 });
  const edgeMaterial = new LineBasicMaterial({ color: 0x294966, transparent: true, opacity: 0.7 });
  let model: Mesh | undefined;
  let edges: LineSegments | undefined;
  let grid: GridHelper | undefined;
  const raycaster = new Raycaster();
  let pointerStart: { id: number; x: number; y: number } | undefined;

  renderer.domElement.addEventListener('pointerdown', event => {
    if (event.isPrimary && event.button === 0) pointerStart = { id: event.pointerId, x: event.clientX, y: event.clientY };
  });
  renderer.domElement.addEventListener('pointercancel', () => { pointerStart = undefined; });
  renderer.domElement.addEventListener('pointerup', event => {
    const start = pointerStart;
    pointerStart = undefined;
    if (!start || start.id !== event.pointerId || Math.hypot(event.clientX - start.x, event.clientY - start.y) > 4) return;
    const rect = renderer.domElement.getBoundingClientRect();
    const pointer = new Vector2((event.clientX - rect.left) / rect.width * 2 - 1,
      1 - (event.clientY - rect.top) / rect.height * 2);
    raycaster.setFromCamera(pointer, camera);
    const hit = model && raycaster.intersectObject(model)[0];
    const triangleFaces = model?.userData.triangleFaces as Uint32Array | undefined;
    onSelect(hit?.faceIndex == null ? undefined : triangleFaces?.[hit.faceIndex]);
  });

  function render(): void {
    if (host.clientWidth && host.clientHeight) renderer.render(scene, camera);
  }

  function resetGrid(): void {
    if (grid) {
      scene.remove(grid);
      grid.dispose();
    }
    const bounds = model?.geometry.boundingBox;
    const center = bounds?.getCenter(new Vector3());
    const size = bounds ? Math.max(10, bounds.getSize(new Vector3()).length() * 2) : 120;
    const step = 10 ** Math.floor(Math.log10(size / 6));
    const divisions = Math.min(40, Math.max(6, Math.ceil(size / step)));
    grid = new GridHelper(step * divisions, divisions, theme.ui['border-strong'], theme.ui['border-color']);
    grid.rotation.x = Math.PI / 2;
    grid.position.set(center?.x ?? 0, center?.y ?? 0, -0.04);
    scene.add(grid);
  }

  function fit(): void {
    const bounds = model?.geometry.boundingBox;
    const center = bounds?.getCenter(new Vector3()) ?? new Vector3();
    const extent = Math.max(1, bounds?.getSize(new Vector3()).length() ?? 60);
    const verticalHalfAngle = Math.PI * camera.fov / 360;
    const limitingHalfAngle = Math.atan(Math.tan(verticalHalfAngle) * Math.min(1, camera.aspect));
    const distance = 0.66 * extent / Math.sin(limitingHalfAngle);
    camera.near = Math.max(0.001, extent / 1000);
    camera.far = Math.max(extent * 100, distance * 4);
    camera.updateProjectionMatrix();
    camera.position.copy(center).addScaledVector(new Vector3(1, -1.55, 1.06).normalize(), distance);
    controls.target.copy(center);
    controls.update();
    render();
  }

  controls.addEventListener('change', render);
  const observer = new ResizeObserver(() => {
    const { clientWidth: width, clientHeight: height } = host;
    if (!width || !height) return;
    renderer.setSize(width, height);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    render();
  });
  observer.observe(host);
  setTheme(theme);
  fit();

  function clear(): void {
    if (model) {
      scene.remove(model);
      model.geometry.dispose();
      model = undefined;
    }
    if (edges) {
      scene.remove(edges);
      edges.geometry.dispose();
      edges = undefined;
    }
    render();
  }

  function update(mesh: ModelMesh, refit: boolean): void {
    clear();
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new BufferAttribute(mesh.positions, 3));
    geometry.setAttribute('normal', new BufferAttribute(mesh.normals, 3));
    geometry.setIndex(new BufferAttribute(mesh.indices, 1));
    geometry.computeBoundingBox();
    model = new Mesh(geometry, material);
    model.userData.triangleFaces = mesh.faces;
    edges = new LineSegments(new EdgesGeometry(geometry, 24), edgeMaterial);
    scene.add(model, edges);
    resetGrid();
    if (refit) fit();
    else render();
  }

  function setSelected(value: boolean): void {
    selected = value;
    const dark = theme.colorScheme === 'dark';
    material.color.set(selected ? theme.canvas.selected : dark ? '#557f9e' : '#8eb3d4');
    edgeMaterial.color.set(selected ? theme.canvas.primary : dark ? '#a5c6df' : '#294966');
    render();
  }

  function setTheme(value: Theme): void {
    theme = value;
    scene.background = new Color(theme.canvas.background);
    resetGrid();
    setSelected(selected);
  }

  return { clear, fit, update, setSelected, setTheme };
}
