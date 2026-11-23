const status = document.querySelector('#status');
const measurements = document.querySelector('#measurements');
const download = document.querySelector('#download');
const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });

function finish(state, message) {
  status.dataset.status = state;
  status.textContent = message;
  worker.terminate();
}

worker.onmessage = ({ data }) => {
  if (data.error) {
    finish('failed', data.error);
    return;
  }

  const { volumes, positions, indices, triangleFaces, step } = data;
  measurements.textContent = [
    `Extrusion  ${volumes[0].toFixed(3)} mm³`,
    `Union      ${volumes[1].toFixed(3)} mm³`,
    `Cut        ${volumes[2].toFixed(3)} mm³`,
    `Mesh       ${positions.length / 3} vertices, ${indices.length / 3} triangles`,
    `B-rep      ${new Set(triangleFaces).size} faces in the mesh`,
  ].join('\n');

  download.disabled = false;
  download.onclick = () => {
    const url = URL.createObjectURL(new Blob([step], { type: 'model/step' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'mircad-kernel-probe.step';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  finish('passed', 'Solidcore built one valid solid and exported STEP.');
};
worker.onerror = ({ message }) => finish('failed', message);
worker.postMessage('run');
