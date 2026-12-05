import JSZip from 'jszip';
import { linearRgbToHex, parseOffMesh } from './off-mesh.js';

export interface ThreeMfExportOptions {
  modelName?: string;
  plateName?: string;
  plateCenterXMm?: number;
  plateCenterYMm?: number;
  scale?: { x: number; y: number; z: number };
}

export interface ThreeMfMeshGroup {
  positions: Float32Array;
  hex?: string;
  name?: string;
}

interface ColorMeshGroup {
  hex: string;
  name?: string;
  vertexMap: Map<string, number>;
  verticesXml: string[];
  trianglesXml: string[];
}

const DEFAULT_FALLBACK_HEX = '#A855F7';

function normalizeHexColor(raw?: string): string {
  if (!raw) return DEFAULT_FALLBACK_HEX;
  const cleaned = raw.trim();
  const sixDigit = /^#([0-9a-f]{6})$/i.exec(cleaned);
  if (sixDigit && sixDigit[1]) {
    return `#${sixDigit[1].toUpperCase()}`;
  }
  const threeDigit = /^#([0-9a-f]{3})$/i.exec(cleaned);
  if (threeDigit && threeDigit[1]) {
    const [r, g, b] = threeDigit[1].toUpperCase().split('');
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  return DEFAULT_FALLBACK_HEX;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function formatCoord(value: number): string {
  const rounded = Math.round(value * 10000) / 10000;
  const safe = Object.is(rounded, -0) ? 0 : rounded;
  if (Number.isInteger(safe)) return String(safe);
  return safe.toFixed(4).replace(/\.?0+$/, '');
}

function resolveScaleFactor(raw?: number): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 1;
}

function getOrAddVertexIndex(
  group: ColorMeshGroup,
  x: number,
  y: number,
  z: number,
): number {
  const fx = formatCoord(x);
  const fy = formatCoord(y);
  const fz = formatCoord(z);
  const key = `${fx}|${fy}|${fz}`;
  const existing = group.vertexMap.get(key);
  if (existing !== undefined) return existing;

  const nextIndex = group.verticesXml.length;
  group.vertexMap.set(key, nextIndex);
  group.verticesXml.push(`          <vertex x="${fx}" y="${fy}" z="${fz}"/>`);
  return nextIndex;
}

function computeBoundsShift(
  groups: Array<{ positions: Float32Array }>,
  sx: number,
  sy: number,
  sz: number,
): { shiftX: number; shiftY: number; shiftZ: number } {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;

  for (const g of groups) {
    const pos = g.positions;
    for (let i = 0; i < pos.length; i += 3) {
      const x = pos[i]! * sx;
      const y = pos[i + 1]! * sy;
      const z = pos[i + 2]! * sz;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (z < minZ) minZ = z;
    }
  }

  return {
    shiftX: Number.isFinite(minX) ? -(minX + maxX) / 2 : 0,
    shiftY: Number.isFinite(minY) ? -(minY + maxY) / 2 : 0,
    shiftZ: Number.isFinite(minZ) ? -minZ : 0,
  };
}

function appendTrianglePositionsToGroup(
  group: ColorMeshGroup,
  positions: Float32Array,
  base: number,
  sx: number,
  sy: number,
  sz: number,
  shiftX: number,
  shiftY: number,
  shiftZ: number,
): void {
  const v1 = getOrAddVertexIndex(
    group,
    positions[base]! * sx + shiftX,
    positions[base + 1]! * sy + shiftY,
    positions[base + 2]! * sz + shiftZ,
  );
  const v2 = getOrAddVertexIndex(
    group,
    positions[base + 3]! * sx + shiftX,
    positions[base + 4]! * sy + shiftY,
    positions[base + 5]! * sz + shiftZ,
  );
  const v3 = getOrAddVertexIndex(
    group,
    positions[base + 6]! * sx + shiftX,
    positions[base + 7]! * sy + shiftY,
    positions[base + 8]! * sz + shiftZ,
  );

  if (v1 === v2 || v2 === v3 || v3 === v1) return;
  group.trianglesXml.push(`          <triangle v1="${v1}" v2="${v2}" v3="${v3}"/>`);
}

async function buildThreeMfFromColorGroups(
  activeGroups: ColorMeshGroup[],
  hasColors: boolean,
  options?: ThreeMfExportOptions,
): Promise<ArrayBuffer> {
  if (activeGroups.length === 0) {
    throw new Error('Nenhuma geometria válida encontrada para exportação 3MF.');
  }

  const baseModelName = (options?.modelName || 'Modelo 3D').trim() || 'Modelo 3D';
  const plateName = (options?.plateName || 'Plate 1').trim() || 'Plate 1';
  const cx = formatCoord(options?.plateCenterXMm ?? 128);
  const cy = formatCoord(options?.plateCenterYMm ?? 128);

  const baseMaterialsXml = activeGroups
    .map(
      (group, index) =>
        `      <base name="Cor ${index + 1} (${group.hex})" displaycolor="${group.hex}FF"/>`,
    )
    .join('\n');

  const meshObjectsXml: string[] = [];
  const componentRefsXml: string[] = [];
  const partConfigsXml: string[] = [];

  activeGroups.forEach((group, index) => {
    const objectId = 2 + index;
    const partName =
      group.name?.trim() ||
      (activeGroups.length > 1
        ? `${baseModelName} - Cor ${index + 1} (${group.hex})`
        : baseModelName);

    meshObjectsXml.push(
      `    <object id="${objectId}" type="model" name="${escapeXml(partName)}" pid="1" pindex="${index}">
      <mesh>
        <vertices>
${group.verticesXml.join('\n')}
        </vertices>
        <triangles>
${group.trianglesXml.join('\n')}
        </triangles>
      </mesh>
    </object>`,
    );

    componentRefsXml.push(`        <component objectid="${objectId}"/>`);
    partConfigsXml.push(
      `    <part id="${objectId}" subtype="normal_part">
      <metadata key="name" value="${escapeXml(partName)}"/>
      <metadata key="extruder" value="${index + 1}"/>
    </part>`,
    );
  });

  const rootObjectId =
    activeGroups.length > 1 ? 2 + activeGroups.length : 2;

  const parentObjectXml =
    activeGroups.length > 1
      ? `\n    <object id="${rootObjectId}" type="model" name="${escapeXml(baseModelName)}">
      <components>
${componentRefsXml.join('\n')}
      </components>
    </object>`
      : '';

  const modelXml = `<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
  <metadata name="Title">${escapeXml(baseModelName)}</metadata>
  <resources>
    <basematerials id="1">
${baseMaterialsXml}
    </basematerials>
${meshObjectsXml.join('\n')}${parentObjectXml}
  </resources>
  <build>
    <item objectid="${rootObjectId}" transform="1 0 0 0 1 0 0 0 1 ${cx} ${cy} 0"/>
  </build>
</model>`;

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>
  <Default Extension="config" ContentType="application/xml"/>
</Types>`;

  const relsXml = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Target="/3D/3dmodel.model" Id="rel-1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>
</Relationships>`;

  const modelSettingsXml = `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <object id="${rootObjectId}">
    <metadata key="name" value="${escapeXml(baseModelName)}"/>
${partConfigsXml.join('\n')}
  </object>
  <plate>
    <metadata key="plater_id" value="1"/>
    <metadata key="plater_name" value="${escapeXml(plateName)}"/>
    <model_instance>
      <metadata key="object_id" value="${rootObjectId}"/>
      <metadata key="instance_id" value="0"/>
    </model_instance>
  </plate>
</config>`;

  const zip = new JSZip();
  zip.file('[Content_Types].xml', contentTypesXml);
  zip.folder('_rels')?.file('.rels', relsXml);
  zip.folder('3D')?.file('3dmodel.model', modelXml);

  const metadataFolder = zip.folder('Metadata');
  metadataFolder?.file('model_settings.config', modelSettingsXml);
  if (hasColors) {
    metadataFolder?.file(
      'project_settings.config',
      JSON.stringify({ filament_colour: activeGroups.map((g) => g.hex) }, null, 2),
    );
  }

  return await zip.generateAsync({
    type: 'arraybuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });
}


/**
 * Converte uma malha OFF (Z-up em mm) para um pacote .3MF colorido posicionado na mesa.
 */
export async function offBufferTo3mf(
  buffer: ArrayBuffer,
  options?: ThreeMfExportOptions,
): Promise<ArrayBuffer> {
  const parsed = parseOffMesh(buffer);
  const { positions, colors, hasColors, triangleCount } = parsed;

  const sx = resolveScaleFactor(options?.scale?.x);
  const sy = resolveScaleFactor(options?.scale?.y);
  const sz = resolveScaleFactor(options?.scale?.z);

  const { shiftX, shiftY, shiftZ } = computeBoundsShift([{ positions }], sx, sy, sz);
  const groupByHex = new Map<string, ColorMeshGroup>();

  for (let t = 0; t < triangleCount; t += 1) {
    const base = t * 9;
    const hex =
      hasColors && colors
        ? linearRgbToHex(colors[base]!, colors[base + 1]!, colors[base + 2]!)
        : DEFAULT_FALLBACK_HEX;

    let group = groupByHex.get(hex);
    if (!group) {
      group = {
        hex,
        vertexMap: new Map<string, number>(),
        verticesXml: [],
        trianglesXml: [],
      };
      groupByHex.set(hex, group);
    }

    appendTrianglePositionsToGroup(
      group,
      positions,
      base,
      sx,
      sy,
      sz,
      shiftX,
      shiftY,
      shiftZ,
    );
  }

  const activeGroups = Array.from(groupByHex.values()).filter(
    (g) => g.trianglesXml.length > 0,
  );
  return await buildThreeMfFromColorGroups(activeGroups, hasColors, options);
}

/**
 * Empacota grupos de malhas (Z-up em mm) com cores explícitas em um arquivo .3MF pronto para fatiamento.
 */
export async function meshGroupsTo3mf(
  groups: readonly ThreeMfMeshGroup[],
  options?: ThreeMfExportOptions,
): Promise<ArrayBuffer> {
  const validInputs = groups.filter((g) => Math.floor(g.positions.length / 9) > 0);
  if (validInputs.length === 0) {
    throw new Error('Nenhuma geometria válida encontrada para exportação 3MF.');
  }

  const sx = resolveScaleFactor(options?.scale?.x);
  const sy = resolveScaleFactor(options?.scale?.y);
  const sz = resolveScaleFactor(options?.scale?.z);
  const { shiftX, shiftY, shiftZ } = computeBoundsShift(validInputs, sx, sy, sz);

  const groupByHex = new Map<string, ColorMeshGroup>();
  let hasExplicitColor = false;

  for (const input of validInputs) {
    if (input.hex) hasExplicitColor = true;
    const hex = normalizeHexColor(input.hex);
    let group = groupByHex.get(hex);
    if (!group) {
      group = {
        hex,
        name: input.name,
        vertexMap: new Map<string, number>(),
        verticesXml: [],
        trianglesXml: [],
      };
      groupByHex.set(hex, group);
    }

    const triCount = Math.floor(input.positions.length / 9);
    for (let t = 0; t < triCount; t += 1) {
      appendTrianglePositionsToGroup(
        group,
        input.positions,
        t * 9,
        sx,
        sy,
        sz,
        shiftX,
        shiftY,
        shiftZ,
      );
    }
  }

  const activeGroups = Array.from(groupByHex.values()).filter(
    (g) => g.trianglesXml.length > 0,
  );
  return await buildThreeMfFromColorGroups(
    activeGroups,
    hasExplicitColor || activeGroups.length > 1,
    options,
  );
}

/**
 * Serializa triângulos não indexados (9 floats por triângulo, em mm) em STL binário padrão.
 */
export function positionsToBinaryStl(
  positions: Float32Array,
  headerLabel = 'ImprimeAI 3D Studio',
): ArrayBuffer {
  const triangleCount = Math.floor(positions.length / 9);
  const buffer = new ArrayBuffer(84 + triangleCount * 50);
  const bytes = new Uint8Array(buffer);
  const headerBytes = new TextEncoder().encode(headerLabel.slice(0, 79));
  bytes.set(headerBytes, 0);

  const view = new DataView(buffer);
  view.setUint32(80, triangleCount, true);

  let offset = 84;
  for (let t = 0; t < triangleCount; t += 1) {
    const base = t * 9;
    const ax = positions[base]!;
    const ay = positions[base + 1]!;
    const az = positions[base + 2]!;
    const bx = positions[base + 3]!;
    const by = positions[base + 4]!;
    const bz = positions[base + 5]!;
    const cx = positions[base + 6]!;
    const cy = positions[base + 7]!;
    const cz = positions[base + 8]!;

    const ux = bx - ax;
    const uy = by - ay;
    const uz = bz - az;
    const vx = cx - ax;
    const vy = cy - ay;
    const vz = cz - az;
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz);
    if (len > 1e-12) {
      nx /= len;
      ny /= len;
      nz /= len;
    } else {
      nx = 0;
      ny = 0;
      nz = 0;
    }

    view.setFloat32(offset, nx, true);
    view.setFloat32(offset + 4, ny, true);
    view.setFloat32(offset + 8, nz, true);

    view.setFloat32(offset + 12, ax, true);
    view.setFloat32(offset + 16, ay, true);
    view.setFloat32(offset + 20, az, true);

    view.setFloat32(offset + 24, bx, true);
    view.setFloat32(offset + 28, by, true);
    view.setFloat32(offset + 32, bz, true);

    view.setFloat32(offset + 36, cx, true);
    view.setFloat32(offset + 40, cy, true);
    view.setFloat32(offset + 44, cz, true);

    view.setUint16(offset + 48, 0, true);
    offset += 50;
  }

  return buffer;
}
