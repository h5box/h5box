export const CADCRAFT = 'cadcraft';
export const CADCRAFT_CLI = 'cadcraft-cli';
export const CADCRAFT_ENV = {
  HOME: '/root',
  LANG: 'zh_CN.UTF-8',
  XDG_RUNTIME_DIR: '/run/user/0',
};
export const CADCRAFT_FELL_BACK_GL =
  /h5box-wgpu: backend gl \(webgpu: .*(no WebGPU|no GPU here|gave no WebGPU adapter)/;
export const NO_CADCRAFT_GPU =
  /libwebgpu: no GPU here.*WebGPU needs a browser page with WebGPU in workers[\s\S]*libEGL: no GPU here.*OpenGL ES needs a browser page with WebGL 2 in workers[\s\S]*FailedToCreateSurfaceForAnyBackend/;
export const NO_CADCRAFT_CRASH = /panicked at|unreachable|RuntimeError/;

export const SAMPLE_DXF_PATH = '/tmp/cadcraft-apartment.dxf';
export const SAMPLE_DWG_PATH = '/tmp/cadcraft-apartment.dwg';
export const SAMPLE_R2018_DWG_PATH = '/tmp/cadcraft-r2018.dwg';
export const ROUNDTRIP_R2018_DXF_PATH = '/tmp/cadcraft-r2018-roundtrip.dxf';
export const SAMPLE_DWT_PATH = '/tmp/cadcraft-apartment.dwt';
export const EDITED_DWG_PATH = '/tmp/cadcraft-edited.dwg';
export const ROUNDTRIP_DXF_PATH = '/tmp/cadcraft-roundtrip.dxf';
export const SECOND_DXF_PATH = '/tmp/cadcraft-second.dxf';
export const STENCIL_PROOF_DXF_PATH = '/tmp/cadcraft-stencil-proof.dxf';
export const EXPORT_PDF_PATH = '/tmp/cadcraft-export.pdf';
export const EXPORT_SVG_PATH = '/tmp/cadcraft-export.svg';
export const EXPORT_PNG_PATH = '/tmp/cadcraft-export.png';
export const SCRIPT_DWG_PATH = '/tmp/cadcraft-scripted.dwg';
export const CHINESE_LABEL = '客厅平面图';

/**
 * Build a minimal ASCII DXF apartment floor plan (outer walls, interior partition, door arc,
 * table circle, and Simplified Chinese room label) without external fixtures.
 */
export function makeSampleDxf(): Uint8Array {
  const lines: string[] = [
    '0', 'SECTION',
    '2', 'HEADER',
    '9', '$INSUNITS', '70', '4',
    '9', '$MEASUREMENT', '70', '1',
    '0', 'ENDSEC',
    '0', 'SECTION',
    '2', 'ENTITIES',
    // Outer apartment perimeter (12000 x 8000 mm)
    '0', 'LINE', '8', '0', '10', '0', '20', '0', '11', '12000', '21', '0',
    '0', 'LINE', '8', '0', '10', '12000', '20', '0', '11', '12000', '21', '8000',
    '0', 'LINE', '8', '0', '10', '12000', '20', '8000', '11', '0', '21', '8000',
    '0', 'LINE', '8', '0', '10', '0', '20', '8000', '11', '0', '21', '0',
    // Interior bedroom partition with doorway opening
    '0', 'LINE', '8', '0', '10', '7000', '20', '0', '11', '7000', '21', '2000',
    '0', 'LINE', '8', '0', '10', '7000', '20', '3000', '11', '7000', '21', '8000',
    '0', 'LINE', '8', '0', '10', '7000', '20', '4500', '11', '12000', '21', '4500',
    // Door swing arc and dining table circle
    '0', 'ARC', '8', '0', '10', '7000', '20', '2000', '40', '1000', '50', '0', '51', '90',
    '0', 'CIRCLE', '8', '0', '10', '3500', '20', '4000', '40', '900',
    '0', 'CIRCLE', '8', '0', '10', '9500', '20', '2200', '40', '600',
    // Simplified Chinese & ASCII labels
    '0', 'TEXT', '8', '0', '10', '2200', '20', '6200', '40', '420', '1', CHINESE_LABEL,
    '0', 'TEXT', '8', '0', '10', '8200', '20', '6000', '40', '360', '1', 'BEDROOM',
    '0', 'ENDSEC',
    '0', 'EOF',
    '',
  ];
  return new TextEncoder().encode(lines.join('\n'));
}

/**
 * Build a distinct 4-entity DXF drawing used to verify portal Open switches documents.
 */
export function makeSecondSampleDxf(): Uint8Array {
  const lines: string[] = [
    '0', 'SECTION',
    '2', 'HEADER',
    '9', '$INSUNITS', '70', '4',
    '9', '$MEASUREMENT', '70', '1',
    '0', 'ENDSEC',
    '0', 'SECTION',
    '2', 'ENTITIES',
    '0', 'LINE', '8', '0', '10', '0', '20', '0', '11', '4000', '21', '0',
    '0', 'LINE', '8', '0', '10', '0', '20', '0', '11', '0', '21', '3000',
    '0', 'CIRCLE', '8', '0', '10', '2000', '20', '1500', '40', '500',
    '0', 'TEXT', '8', '0', '10', '800', '20', '2200', '40', '300', '1', '次卧草图',
    '0', 'ENDSEC',
    '0', 'EOF',
    '',
  ];
  return new TextEncoder().encode(lines.join('\n'));
}

/**
 * Build a dense red grid spanning [0..10000, 0..10000] so that a polygonal Layout1 viewport clips
 * lines at its bounding-box corners (visible ink bleed when CADCRAFT_STENCIL=0, clean paper white
 * when Depth24PlusStencil8 hardware stencil clipping is active).
 */
export function makeStencilProofDxf(): Uint8Array {
  const lines: string[] = [
    '0', 'SECTION',
    '2', 'HEADER',
    '9', '$INSUNITS', '70', '4',
    '9', '$MEASUREMENT', '70', '1',
    '0', 'ENDSEC',
    '0', 'SECTION',
    '2', 'ENTITIES',
  ];
  for (let i = 0; i <= 20; i++) {
    const v = String(i * 500);
    // ACI color 1 (red) horizontal and vertical lines spanning the full square.
    lines.push('0', 'LINE', '8', '0', '62', '1', '10', '0', '20', v, '11', '10000', '21', v);
    lines.push('0', 'LINE', '8', '0', '62', '1', '10', v, '20', '0', '11', v, '21', '10000');
  }
  lines.push('0', 'ENDSEC', '0', 'EOF', '');
  return new TextEncoder().encode(lines.join('\n'));
}
