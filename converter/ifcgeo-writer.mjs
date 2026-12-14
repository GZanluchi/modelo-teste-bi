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
 *
 * Metadados (JSON "meta"): expressId[], globalId[], name[], types[], typeIndex[],
 *   storeys[{name, elevation, globalId}], storeyIndex[] (-1 = sem pavimento).
 *   Campos novos são opcionais: leitores antigos os ignoram.
 */

export const IFCGEO_VERSION = 1;

/** Categorias que o conversor pode deixar de fora (nomes de entidade IFC). */
export const EXCLUDE_GROUPS = {
    reinforcement: ["IFCREINFORCINGBAR", "IFCREINFORCINGMESH", "IFCREINFORCINGELEMENT",
        "IFCTENDON", "IFCTENDONANCHOR", "IFCTENDONCONDUIT"],
    furniture: ["IFCFURNISHINGELEMENT", "IFCFURNITURE", "IFCSYSTEMFURNITUREELEMENT"]
};

/** Nunca desenhados: vazios de abertura e elementos virtuais. */
const ALWAYS_EXCLUDED = ["IFCOPENINGELEMENT", "IFCOPENINGSTANDARDCASE", "IFCVIRTUALELEMENT"];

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

function refValue(ref) {
    if (ref === null || ref === undefined) return -1;
    if (typeof ref === "number") return ref;
    return ref.value !== undefined ? Number(ref.value) : -1;
}

function vectorToArray(vector) {
    if (!vector) return [];
    if (Array.isArray(vector)) return vector;
    const out = [];
    const n = typeof vector.size === "function" ? vector.size() : 0;
    for (let i = 0; i < n; i++) out.push(vector.get(i));
    return out;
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
 * Pavimento de cada elemento: segue IfcRelContainedInSpatialStructure e
 * IfcRelAggregates (peça → conjunto, elemento → ambiente) até um IfcBuildingStorey.
 */
export function readStoreys(api, modelID, codes) {
    const result = { storeys: [], byExpressId: new Map(), storeyOf: () => -1 };
    if (!codes || !codes.IFCBUILDINGSTOREY) return result;

    const storeyIds = vectorToArray(api.GetLineIDsWithType(modelID, codes.IFCBUILDINGSTOREY));
    if (storeyIds.length === 0) return result;

    const storeys = storeyIds.map((id) => {
        let line = null;
        try { line = api.GetLine(modelID, id, false); } catch (e) { line = null; }
        const elevation = Number(fieldValue(line, "Elevation"));
        return {
            id,
            name: decodeIfcString(fieldValue(line, "Name")) || decodeIfcString(fieldValue(line, "LongName")) || ("Pavimento #" + id),
            elevation: Number.isFinite(elevation) ? elevation : null,
            globalId: fieldValue(line, "GlobalId")
        };
    });
    storeys.sort((a, b) => (a.elevation ?? 0) - (b.elevation ?? 0));
    const storeyIndex = new Map(storeys.map((s, i) => [s.id, i]));

    const container = new Map();
    const readRelations = (code, from, to) => {
        if (!code) return;
        for (const relId of vectorToArray(api.GetLineIDsWithType(modelID, code))) {
            let rel = null;
            try { rel = api.GetLine(modelID, relId, false); } catch (e) { rel = null; }
            if (!rel) continue;
            const parent = refValue(rel[from]);
            const children = Array.isArray(rel[to]) ? rel[to] : [];
            for (const child of children) {
                const childId = refValue(child);
                if (childId >= 0 && !container.has(childId)) container.set(childId, parent);
            }
        }
    };
    readRelations(codes.IFCRELCONTAINEDINSPATIALSTRUCTURE, "RelatingStructure", "RelatedElements");
    readRelations(codes.IFCRELAGGREGATES, "RelatingObject", "RelatedObjects");

    const cache = new Map();
    const storeyOf = (id) => {
        if (cache.has(id)) return cache.get(id);
        let current = id;
        let found = -1;
        for (let depth = 0; depth < 16 && current >= 0; depth++) {
            if (storeyIndex.has(current)) { found = storeyIndex.get(current); break; }
            current = container.has(current) ? container.get(current) : -1;
        }
        cache.set(id, found);
        return found;
    };

    result.storeys = storeys.map((s) => ({ name: s.name, elevation: s.elevation, globalId: s.globalId }));
    result.storeyOf = storeyOf;
    return result;
}

/**
 * Converte um modelo aberto no web-ifc para bytes IFCGEO (sem compressão).
 * @param api      instância de IfcAPI já inicializada
 * @param modelID  id retornado por OpenModel
 * @param source   nome do arquivo de origem
 * @param onProgress (opcional) callback(texto)
 * @param options  { exclude: string[] (nomes IFC), codes: constantes do web-ifc }
 */
export function buildIfcGeo(api, modelID, source, onProgress, options = {}) {
    const excluded = new Set(ALWAYS_EXCLUDED.concat(options.exclude || []).map((s) => s.toUpperCase()));
    const geomIndex = new Map();
    const elementIndex = new Map();
    const expressIds = [];

    const gInts = new Grow(Uint32Array);
    const gFloats = new Grow(Float64Array);
    const positions = new Grow(Uint16Array, 1 << 18);
    const normals = new Grow(Int8Array, 1 << 18);
    const indices16 = new Grow(Uint16Array, 1 << 18);
    const indices32 = new Grow(Uint32Array);
    const instances = []; // [gi, ei, rgba, r0..r8, tx, ty, tz]

    let geometryCount = 0;
    let vertexTotal = 0;
    let vertexBeforeWeld = 0;
    let triangleInstances = 0;
    let skippedByType = 0;

    // Tabela de fusão de vértices (reaproveitada entre geometrias).
    let table = new Int32Array(1 << 16);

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

            // Quantiza e funde vértices idênticos (posição + normal).
            let size = 64;
            while (size < vertexCount * 2) size *= 2;
            if (size > table.length) table = new Int32Array(size);
            table.fill(-1, 0, size);
            const mask = size - 1;

            const vertexOffset = positions.length / 3;
            positions.reserve(vertexCount * 3);
            normals.reserve(vertexCount * 3);
            const P = positions.data;
            const N = normals.data;
            const base = positions.length;
            const remap = new Uint32Array(vertexCount);
            let unique = 0;

            for (let k = 0; k < vertexCount; k++) {
                const o = k * 6;
                const qx = sx > 0 ? Math.round((v[o] - minX) / sx) : 0;
                const qy = sy > 0 ? Math.round((v[o + 1] - minY) / sy) : 0;
                const qz = sz > 0 ? Math.round((v[o + 2] - minZ) / sz) : 0;
                const nx = Math.max(-127, Math.min(127, Math.round(v[o + 3] * 127)));
                const ny = Math.max(-127, Math.min(127, Math.round(v[o + 4] * 127)));
                const nz = Math.max(-127, Math.min(127, Math.round(v[o + 5] * 127)));

                let h = Math.imul(qx, 73856093) ^ Math.imul(qy, 19349663) ^ Math.imul(qz, 83492791) ^
                    Math.imul(nx + 128, 2654435761) ^ Math.imul(ny + 128, 40503) ^ Math.imul(nz + 128, 9973);
                h = (h ^ (h >>> 15)) & mask;

                let slot = table[h];
                while (slot !== -1) {
                    const p = base + slot * 3;
                    if (P[p] === qx && P[p + 1] === qy && P[p + 2] === qz &&
                        N[p] === nx && N[p + 1] === ny && N[p + 2] === nz) break;
                    h = (h + 1) & mask;
                    slot = table[h];
                }
                if (slot === -1) {
                    slot = unique++;
                    table[h] = slot;
                    const p = base + slot * 3;
                    P[p] = qx; P[p + 1] = qy; P[p + 2] = qz;
                    N[p] = nx; N[p + 1] = ny; N[p + 2] = nz;
                }
                remap[k] = slot;
            }
            positions.length = base + unique * 3;
            normals.length = base + unique * 3;

            // Índices remapeados, sem triângulos degenerados.
            const wide = unique > 65535 ? 1 : 0;
            const target = wide ? indices32 : indices16;
            const indexOffset = target.length;
            target.reserve(ix.length);
            let w = indexOffset;
            for (let k = 0; k + 2 < ix.length; k += 3) {
                const a = remap[ix[k]], b = remap[ix[k + 1]], c = remap[ix[k + 2]];
                if (a === b || b === c || a === c) continue;
                target.data[w] = a; target.data[w + 1] = b; target.data[w + 2] = c;
                w += 3;
            }
            target.length = w;
            if (w === indexOffset) {
                positions.length = base;
                normals.length = base;
                return -1;
            }

            gFloats.reserve(6);
            gFloats.push(minX); gFloats.push(minY); gFloats.push(minZ);
            gFloats.push(sx); gFloats.push(sy); gFloats.push(sz);
            gInts.reserve(5);
            gInts.push(unique); gInts.push(w - indexOffset); gInts.push(vertexOffset);
            gInts.push(indexOffset); gInts.push(wide);

            vertexTotal += unique;
            vertexBeforeWeld += vertexCount;
            return geometryCount++;
        } finally {
            geometry.delete();
        }
    };

    const onMesh = (mesh) => {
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
            const c = pg.color;
            const c8 = (value) => Math.max(0, Math.min(255, Math.round(value * 255)));
            const rgba = (c8(c.x) | (c8(c.y) << 8) | (c8(c.z) << 16) | (c8(c.w) << 24)) >>> 0;
            instances.push([gi, ei, rgba, t[0], t[1], t[2], t[4], t[5], t[6], t[8], t[9], t[10], t[12], t[13], t[14]]);
            triangleInstances += gInts.data[gi * 5 + 1] / 3;
        }
    };

    const typeNameOf = (code) => {
        try { return String(api.GetNameFromTypeCode(code) || "").toUpperCase(); } catch (e) { return ""; }
    };

    if (onProgress) onProgress("Gerando geometria...");

    // Caminho rápido: só tessela os tipos desejados (armaduras etc. nem são processadas).
    let streamed = false;
    if (typeof api.StreamAllMeshesWithTypes === "function" && typeof api.GetAllTypesOfModel === "function") {
        try {
            const all = api.GetAllTypesOfModel(modelID) || [];
            const wanted = [];
            for (const t of all) {
                const name = String(t.typeName || typeNameOf(t.typeID)).toUpperCase();
                const isElement = typeof api.IsIfcElement === "function" ? api.IsIfcElement(t.typeID) : true;
                if (!isElement) continue;
                if (excluded.has(name)) { skippedByType++; continue; }
                wanted.push(t.typeID);
            }
            if (wanted.length > 0) {
                api.StreamAllMeshesWithTypes(modelID, wanted, onMesh);
                streamed = expressIds.length > 0;
            }
        } catch (error) {
            streamed = false;
        }
    }
    // Reserva: percorre tudo e descarta os tipos excluídos depois.
    if (!streamed) {
        api.StreamAllMeshes(modelID, (mesh) => {
            let name = "";
            try { name = typeNameOf(api.GetLineType(modelID, mesh.expressID)); } catch (e) { name = ""; }
            if (excluded.has(name)) return;
            onMesh(mesh);
        });
    }

    if (onProgress) onProgress("Lendo pavimentos e propriedades de " + expressIds.length + " elementos...");

    let storeyInfo = { storeys: [], storeyOf: () => -1 };
    try {
        storeyInfo = readStoreys(api, modelID, options.codes);
    } catch (error) {
        storeyInfo = { storeys: [], storeyOf: () => -1 };
    }

    const types = [];
    const typeLookup = new Map();
    const typeIndex = [];
    const globalId = [];
    const name = [];
    const storeyIndex = [];
    for (const id of expressIds) {
        let line = null;
        try {
            line = api.GetLine(modelID, id, false);
        } catch (error) {
            line = null;
        }
        globalId.push(fieldValue(line, "GlobalId"));
        name.push(decodeIfcString(fieldValue(line, "Name")));
        const typeName = line ? typeNameOf(line.type) : "";
        if (!typeLookup.has(typeName)) {
            typeLookup.set(typeName, types.length);
            types.push(typeName);
        }
        typeIndex.push(typeLookup.get(typeName));
        storeyIndex.push(storeyInfo.storeyOf(id));
    }

    // Instâncias do mesmo elemento ficam contíguas: menos trechos no visual.
    instances.sort((a, b) => a[1] - b[1]);
    const pRot = new Float32Array(instances.length * 9);
    const pTrans = new Float64Array(instances.length * 3);
    const pInts = new Uint32Array(instances.length * 3);
    instances.forEach((it, i) => {
        pInts[i * 3] = it[0]; pInts[i * 3 + 1] = it[1]; pInts[i * 3 + 2] = it[2];
        for (let k = 0; k < 9; k++) pRot[i * 9 + k] = it[3 + k];
        pTrans[i * 3] = it[12]; pTrans[i * 3 + 1] = it[13]; pTrans[i * 3 + 2] = it[14];
    });

    // ---- Serialização ----
    const sections = [
        ["gInts", gInts.view()],
        ["gFloats", gFloats.view()],
        ["positions", positions.view()],
        ["normals", normals.view()],
        ["indices16", indices16.view()],
        ["indices32", indices32.view()],
        ["pRot", pRot],
        ["pTrans", pTrans],
        ["pInts", pInts]
    ];

    const align8 = (n) => (n + 7) & ~7;
    const sectionTable = {};
    let binaryLength = 0;
    for (const [key, array] of sections) {
        binaryLength = align8(binaryLength);
        sectionTable[key] = [binaryLength, array.length];
        binaryLength += array.byteLength;
    }

    const counts = {
        geometries: geometryCount,
        instances: instances.length,
        elements: expressIds.length,
        vertices: vertexTotal,
        verticesBeforeWeld: vertexBeforeWeld,
        triangles: Math.round(triangleInstances),
        storeys: storeyInfo.storeys.length,
        excludedTypes: skippedByType
    };

    const header = {
        format: "ifcgeo",
        version: IFCGEO_VERSION,
        source,
        created: new Date().toISOString(),
        counts,
        sections: sectionTable,
        meta: {
            expressId: expressIds, globalId, name, types, typeIndex,
            storeys: storeyInfo.storeys, storeyIndex
        }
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
        out.set(new Uint8Array(array.buffer, array.byteOffset, array.byteLength), binaryStart + sectionTable[key][0]);
    }

    return { bytes: out, counts };
}
