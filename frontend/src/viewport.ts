import {
  BufferAttribute, BufferGeometry, Color, DirectionalLight, EdgesGeometry, GridHelper,
  HemisphereLight, LineBasicMaterial, LineSegments, Mesh, MeshStandardMaterial,
  PerspectiveCamera, Scene, Vector3, WebGLRenderer,
} from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { ModelMesh } from './modelProtocol';

export function createViewport(host: HTMLElement) {
  const renderer = new WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.domElement.setAttribute('aria-label', '3D model viewport');
  host.append(renderer.domElement);

  const scene = new Scene();
  scene.background = new Color(0xe8eef4);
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

  function render(): void {
    if (host.clientWidth && host.clientHeight) renderer.render(scene, camera);
  }

  function resetGrid(size: number, x = 0, y = 0): void {
    if (grid) {
      scene.remove(grid);
      grid.dispose();
    }
    const step = 10 ** Math.floor(Math.log10(size / 6));
    const divisions = Math.min(40, Math.max(6, Math.ceil(size / step)));
    grid = new GridHelper(step * divisions, divisions, 0x98abc1, 0xbac8d7);
    grid.rotation.x = Math.PI / 2;
    grid.position.set(x, y, -0.04);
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
  resetGrid(120);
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
    const bounds = geometry.boundingBox!;
    const center = bounds.getCenter(new Vector3());
    resetGrid(Math.max(10, bounds.getSize(new Vector3()).length() * 2), center.x, center.y);
    if (refit) fit();
    else render();
  }

  return { clear, fit, update };
}
