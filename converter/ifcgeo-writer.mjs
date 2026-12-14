/*
 * Gravador do formato IFCGEO v1 (geometria pré-processada para o IFC Viewer 3D).
 *
 * Layout (little-endian, antes do GZip):
 *   0   "IFCG"            magic (4 bytes)
 *   4   u32 versão        = 1
 *   8   u32 tamanho JSON
 *   12  JSON UTF-8        (contagens, seções e metadados dos elementos)
 *   ... binário alinhado a 8 bytes; seções com [offset, quantidade] no JSON,
 *       offset em bytes relativo ao início do binário.
 *
 * Seções:
 *   gInts    u32 x5 por geometria única: vértices, índices, offsetVértice, offsetÍndice, largo(0/1)
 *   gFloats  f64 x6 por geometria: min xyz, passo xyz (quantização 16 bits)
 *   positions u16 x3 por vértice      normals i8 x3 por vértice
 *   indices16 u16 / indices32 u32     (largo = geometria com mais de 65.535 vértices)
 *   pRot     f32 x9 por instância (colunas 0-2 da matriz)
 *   pTrans   f64 x3 por instância (translação absoluta)
 *   pInts    u32 x3 por instância: geometria, elemento, cor RGBA
 */

export const IFCGEO_VERSION = 1;

class Grow {
    constructor(Type, capacity = 1 << 14) {
        this.Type = Type;
        this.data = new Type(capacity);
        this.length = 0;
    }
    reserve(extra) {
        const need = this.length + extra;
        if (need <= this.data.length) return;
        let capacity = this.data.length;
        while (capacity < need) capacity *= 2;
        const next = new this.Type(capacity);
        next.set(this.data.subarray(0, this.length));
        this.data = next;
    }
    push(value) {
        this.reserve(1);
        this.data[this.length++] = value;
    }
    view() {
        return this.data.subarray(0, this.length);
    }
}

function fieldValue(line, name) {
    if (!line || line[name] === null || line[name] === undefined) return "";
    const raw = line[name].value !== undefined ? line[name].value : line[name];
    return raw === null || raw === undefined ? "" : String(raw);
}

export function decodeIfcString(value) {
    if (!value) return "";
    return value
        .replace(/\\X2\\([0-9A-F]+)\\X0\\/gi, (_m, hex) => {
            let out = "";
            for (let i = 0; i + 4 <= hex.length; i += 4) out += String.fromCharCode(parseInt(hex.substr(i, 4), 16));
            return out;
        })
        .replace(/\\X\\([0-9A-F]{2})/gi, (_m, hex) => String.fromCharCode(parseInt(hex, 16)));
}

/**
 * Converte um modelo aberto no web-ifc para bytes IFCGEO (sem compressão).
 * @param api      instância de IfcAPI já inicializada
 * @param modelID  id retornado por OpenModel
 * @param source   nome do arquivo de origem
 * @param onProgress (opcional) callback(texto)
 */
export function buildIfcGeo(api, modelID, source, onProgress) {
    const geomIndex = new Map();
    const elementIndex = new Map();
    const expressIds = [];

    const gInts = new Grow(Uint32Array);
    const gFloats = new Grow(Float64Array);
    const positions = new Grow(Uint16Array, 1 << 18);
    const normals = new Grow(Int8Array, 1 << 18);
    const indices16 = new Grow(Uint16Array, 1 << 18);
    const indices32 = new Grow(Uint32Array);
    const pRot = new Grow(Float32Array);
    const pTrans = new Grow(Float64Array);
    const pInts = new Grow(Uint32Array);

    let geometryCount = 0;
    let vertexTotal = 0;
    let triangleInstances = 0;

    const addGeometry = (geometryExpressID) => {
        const geometry = api.GetGeometry(modelID, geometryExpressID);
        try {
            const v = api.GetVertexArray(geometry.GetVertexData(), geometry.GetVertexDataSize());
            const ix = api.GetIndexArray(geometry.GetIndexData(), geometry.GetIndexDataSize());
            if (!v || !ix || v.length === 0 || ix.length === 0) return -1;

            const vertexCount = v.length / 6;
            let minX = Infinity, minY = Infinity, minZ = Infinity;
            let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
            for (let k = 0; k < vertexCount; k++) {
                const o = k * 6;
                const x = v[o], y = v[o + 1], z = v[o + 2];
                if (x < minX) minX = x; if (x > maxX) maxX = x;
                if (y < minY) minY = y; if (y > maxY) maxY = y;
                if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
            }
            const sx = (maxX - minX) / 65535;
            const sy = (maxY - minY) / 65535;
            const sz = (maxZ - minZ) / 65535;

            gFloats.reserve(6);
            gFloats.push(minX); gFloats.push(minY); gFloats.push(minZ);
            gFloats.push(sx); gFloats.push(sy); gFloats.push(sz);

            const vertexOffset = positions.length / 3;
            positions.reserve(vertexCount * 3);
            normals.reserve(vertexCount * 3);
            const P = positions.data;
            const N = normals.data;
            let p = positions.length;
            const q = (value, min, step) => (step > 0 ? Math.round((value - min) / step) : 0);
            const n8 = (value) => Math.max(-127, Math.min(127, Math.round(value * 127)));
            for (let k = 0; k < vertexCount; k++) {
                const o = k * 6;
                P[p] = q(v[o], minX, sx);
                P[p + 1] = q(v[o + 1], minY, sy);
                P[p + 2] = q(v[o + 2], minZ, sz);
                N[p] = n8(v[o + 3]);
                N[p + 1] = n8(v[o + 4]);
                N[p + 2] = n8(v[o + 5]);
                p += 3;
            }
            positions.length = p;
            normals.length = p;

            const wide = vertexCount > 65535 ? 1 : 0;
            const target = wide ? indices32 : indices16;
            const indexOffset = target.length;
            target.reserve(ix.length);
            for (let k = 0; k < ix.length; k++) target.data[indexOffset + k] = ix[k];
            target.length = indexOffset + ix.length;

            gInts.reserve(5);
            gInts.push(vertexCount); gInts.push(ix.length); gInts.push(vertexOffset);
            gInts.push(indexOffset); gInts.push(wide);

            vertexTotal += vertexCount;
            return geometryCount++;
        } finally {
            geometry.delete();
        }
    };

    if (onProgress) onProgress("Gerando geometria...");

    api.StreamAllMeshes(modelID, (mesh) => {
        const expressID = mesh.expressID;
        const placed = mesh.geometries;
        const count = placed.size();
        for (let i = 0; i < count; i++) {
            const pg = placed.get(i);
            let gi = geomIndex.get(pg.geometryExpressID);
            if (gi === undefined) {
                gi = addGeometry(pg.geometryExpressID);
                geomIndex.set(pg.geometryExpressID, gi);
            }
            if (gi < 0) continue;

            let ei = elementIndex.get(expressID);
            if (ei === undefined) {
                ei = expressIds.length;
                elementIndex.set(expressID, ei);
                expressIds.push(expressID);
            }

            const t = pg.flatTransformation;
            pRot.reserve(9);
            pRot.push(t[0]); pRot.push(t[1]); pRot.push(t[2]);
            pRot.push(t[4]); pRot.push(t[5]); pRot.push(t[6]);
            pRot.push(t[8]); pRot.push(t[9]); pRot.push(t[10]);
            pTrans.reserve(3);
            pTrans.push(t[12]); pTrans.push(t[13]); pTrans.push(t[14]);

            const c = pg.color;
            const c8 = (value) => Math.max(0, Math.min(255, Math.round(value * 255)));
            const rgba = (c8(c.x) | (c8(c.y) << 8) | (c8(c.z) << 16) | (c8(c.w) << 24)) >>> 0;
            pInts.reserve(3);
            pInts.push(gi); pInts.push(ei); pInts.push(rgba);

            triangleInstances += gInts.data[gi * 5 + 1] / 3;
        }
    });

    if (onProgress) onProgress("Lendo propriedades de " + expressIds.length + " elementos...");

    const types = [];
    const typeLookup = new Map();
    const typeIndex = [];
    const globalId = [];
    const name = [];
    for (const id of expressIds) {
        let line = null;
        try {
            line = api.GetLine(modelID, id, false);
        } catch (error) {
            line = null;
        }
        globalId.push(fieldValue(line, "GlobalId"));
        name.push(decodeIfcString(fieldValue(line, "Name")));
        let typeName = "";
        try {
            if (line && typeof api.GetNameFromTypeCode === "function") typeName = api.GetNameFromTypeCode(line.type) || "";
        } catch (error) {
            typeName = "";
        }
        if (!typeLookup.has(typeName)) {
            typeLookup.set(typeName, types.length);
            types.push(typeName);
        }
        typeIndex.push(typeLookup.get(typeName));
    }

    // ---- Serialização ----
    const sections = [
        ["gInts", gInts.view()],
        ["gFloats", gFloats.view()],
        ["positions", positions.view()],
        ["normals", normals.view()],
        ["indices16", indices16.view()],
        ["indices32", indices32.view()],
        ["pRot", pRot.view()],
        ["pTrans", pTrans.view()],
        ["pInts", pInts.view()]
    ];

    const align8 = (n) => (n + 7) & ~7;
    const table = {};
    let binaryLength = 0;
    for (const [key, array] of sections) {
        binaryLength = align8(binaryLength);
        table[key] = [binaryLength, array.length];
        binaryLength += array.byteLength;
    }

    const header = {
        format: "ifcgeo",
        version: IFCGEO_VERSION,
        source,
        created: new Date().toISOString(),
        counts: {
            geometries: geometryCount,
            instances: pInts.length / 3,
            elements: expressIds.length,
            vertices: vertexTotal,
            triangles: Math.round(triangleInstances)
        },
        sections: table,
        meta: { expressId: expressIds, globalId, name, types, typeIndex }
    };

    const json = new TextEncoder().encode(JSON.stringify(header));
    const binaryStart = align8(12 + json.length);
    const out = new Uint8Array(binaryStart + align8(binaryLength));
    const view = new DataView(out.buffer);
    out[0] = 0x49; out[1] = 0x46; out[2] = 0x43; out[3] = 0x47; // "IFCG"
    view.setUint32(4, IFCGEO_VERSION, true);
    view.setUint32(8, json.length, true);
    out.set(json, 12);
    for (const [key, array] of sections) {
        const offset = binaryStart + table[key][0];
        out.set(new Uint8Array(array.buffer, array.byteOffset, array.byteLength), offset);
    }

    return { bytes: out, counts: header.counts };
}
