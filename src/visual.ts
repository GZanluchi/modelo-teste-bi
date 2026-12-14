/* eslint-disable */
"use strict";

/*
 * IFC Viewer 3D para Power BI — v1.1
 *
 * Fluxo principal (recomendado):
 *   SharePoint ──(Power Query, autenticação do Power BI)──► tabela "ModelosIFC"
 *   [Modelo | Indice | Dados(base64, GZip)] ──► este visual remonta, descomprime
 *   e abre o IFC com web-ifc (WASM embutido no pacote, sem CDN).
 *
 * Fluxos alternativos: URL direta com CORS (painel de formatação) e upload local.
 */

import powerbi from "powerbi-visuals-api";
// Estilos do visual (sem este import o pbiviz 6 não aplica o visual.less).
// @ts-ignore: módulo .less resolvido pelo webpack do pbiviz
import "./../style/visual.less";

import {
    AmbientLight,
    Box3,
    BufferAttribute,
    BufferGeometry,
    Color,
    DirectionalLight,
    DoubleSide,
    GridHelper,
    Material,
    Mesh,
    MeshBasicMaterial,
    MeshLambertMaterial,
    PerspectiveCamera,
    Raycaster,
    Scene,
    Sphere,
    Vector2,
    Vector3,
    WebGLRenderer
} from "three";

import { OrbitControls } from "three/examples/jsm/controls/OrbitControls";
import { IfcAPI } from "web-ifc";

// Arquivo gerado por scripts/embed-wasm.js antes do build (npm run package).
import { WEB_IFC_WASM_BASE64, WEB_IFC_VERSION } from "./webIfcWasm";

type IVisual = powerbi.extensibility.visual.IVisual;
type VisualConstructorOptions = powerbi.extensibility.visual.VisualConstructorOptions;
type VisualUpdateOptions = powerbi.extensibility.visual.VisualUpdateOptions;
type IVisualHost = powerbi.extensibility.visual.IVisualHost;
type DataView = powerbi.DataView;
type FormattingModel = powerbi.visuals.FormattingModel;

// ---------------------------------------------------------------------------
// Constantes
// ---------------------------------------------------------------------------

const MAT_OPAQUE = 0;
const MAT_GLASS = 1;
const MAT_GHOST = 2;

/** Limite de vértices por lote de geometria mesclada. */
const MAX_BATCH_VERTICES = 3000000;

/** Chave do modelo aberto manualmente (URL direta ou upload). */
const MANUAL_KEY = "__manual__";

/**
 * Orçamento de vértices mantidos em memória (visíveis + ocultos). Modelos
 * ocultos ao trocar de obra ficam em cache até estourar este limite (LRU).
 */
const MAX_CACHED_VERTICES = 9000000;

/** FilterAction da API (merge = 0, remove = 1). Literais evitam const enum. */
const FILTER_MERGE = 0;
const FILTER_REMOVE = 1;

// ---------------------------------------------------------------------------
// Tipos
// ---------------------------------------------------------------------------

interface Settings {
    wasmPath: string;
    directUrl: string;
    allowUpload: boolean;
    backgroundColor: string;
    showGrid: boolean;
    showToolbar: boolean;
    isolate: boolean;
    ghostOpacity: number;
    selectionColor: string;
    filterTable: string;
    filterColumn: string;
}

const DEFAULT_SETTINGS: Settings = {
    wasmPath: "",
    directUrl: "",
    allowUpload: true,
    backgroundColor: "#f3f5f7",
    showGrid: true,
    showToolbar: true,
    isolate: false,
    ghostOpacity: 0.12,
    selectionColor: "#ff7a00",
    filterTable: "",
    filterColumn: ""
};

/** Trecho contínuo do índice de um lote que pertence a um elemento. */
interface BatchElement {
    key: string;
    start: number;
    count: number;
    glass: boolean;
}

interface Batch {
    modelKey: string;
    mesh: Mesh;
    geometry: BufferGeometry;
    /** Índices originais (ordem de construção). */
    baseIndex: Uint32Array;
    /** Índices reordenados por estado (opaco / vidro / fantasma). */
    workIndex: Uint32Array;
    indexAttr: BufferAttribute;
    elements: BatchElement[];
    /** Para cada triângulo de workIndex: posição em elements. */
    triOwner: Int32Array;
}

interface ElementInfo {
    expressId: number;
    globalId: string;
    type: string;
    name: string;
    storey: string;
}

interface LoadedModel {
    key: string;
    label: string;
    signature: string;
    /** id no web-ifc; -1 para modelos .ifcgeo (não usam web-ifc). */
    modelID: number;
    batches: Batch[];
    elementKeys: string[];
    keyToGlobal: Map<string, string>;
    globalIndexed: boolean;
    /** Metadados embutidos (.ifcgeo). */
    info: Map<string, ElementInfo> | null;
    visible: boolean;
    lastUsed: number;
    vertexCount: number;
    source: "ifc" | "ifcgeo";
}

/** Conteúdo de um arquivo .ifcgeo já separado em seções. */
export interface IfcGeoData {
    header: any;
    gInts: Uint32Array;
    gFloats: Float64Array;
    positions: Uint16Array;
    normals: Int8Array;
    indices16: Uint16Array;
    indices32: Uint32Array;
    pRot: Float32Array;
    pTrans: Float64Array;
    pInts: Uint32Array;
}

interface DesiredModel {
    key: string;
    label: string;
    chunks: string[];
    signature: string;
}

interface ParsedData {
    models: Map<string, DesiredModel>;
    /** null = sem destaque; senão "#id1,id2,..." */
    highlightRaw: string | null;
    warnings: string[];
}

// ---------------------------------------------------------------------------
// Buffers crescentes (evitam arrays JS gigantes durante a extração)
// ---------------------------------------------------------------------------

class F32Builder {
    public data: Float32Array = new Float32Array(1 << 16);
    public length = 0;

    public reserve(extra: number): void {
        const need = this.length + extra;
        if (need <= this.data.length) {
            return;
        }
        let capacity = this.data.length;
        while (capacity < need) {
            capacity *= 2;
        }
        const next = new Float32Array(capacity);
        next.set(this.data.subarray(0, this.length));
        this.data = next;
    }

    public toArray(): Float32Array {
        return this.data.slice(0, this.length);
    }
}

class U32Builder {
    public data: Uint32Array = new Uint32Array(1 << 16);
    public length = 0;

    public reserve(extra: number): void {
        const need = this.length + extra;
        if (need <= this.data.length) {
            return;
        }
        let capacity = this.data.length;
        while (capacity < need) {
            capacity *= 2;
        }
        const next = new Uint32Array(capacity);
        next.set(this.data.subarray(0, this.length));
        this.data = next;
    }

    public toArray(): Uint32Array {
        return this.data.slice(0, this.length);
    }
}

class BatchBuilder {
    public positions = new F32Builder();
    public normals = new F32Builder();
    public colors = new F32Builder();
    public indices = new U32Builder();
    public elements: BatchElement[] = [];

    public get vertexCount(): number {
        return this.positions.length / 3;
    }

    public isEmpty(): boolean {
        return this.indices.length === 0;
    }
}

// ---------------------------------------------------------------------------
// Utilitários puros (exportados para teste)
// ---------------------------------------------------------------------------

export function base64ToBytes(base64: string): Uint8Array {
    const clean = base64.replace(/[^A-Za-z0-9+/=]/g, "");
    const binary = atob(clean);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        out[i] = binary.charCodeAt(i);
    }
    return out;
}

export function headText(bytes: Uint8Array, length: number): string {
    const n = Math.min(length, bytes.length);
    let s = "";
    for (let i = 0; i < n; i++) {
        s += String.fromCharCode(bytes[i]);
    }
    return s;
}

export function looksLikeIfc(bytes: Uint8Array): boolean {
    return /ISO-10303-21/.test(headText(bytes, 256));
}

/** Magic "IFCG" do formato pré-processado. */
export function isIfcGeo(bytes: Uint8Array): boolean {
    return bytes.length > 12 &&
        bytes[0] === 0x49 && bytes[1] === 0x46 && bytes[2] === 0x43 && bytes[3] === 0x47;
}

export function parseIfcGeo(bytes: Uint8Array): IfcGeoData {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const version = view.getUint32(4, true);
    if (version !== 1) {
        throw new Error("Versão de .ifcgeo não suportada (" + version + "). Atualize o visual.");
    }
    const jsonLength = view.getUint32(8, true);
    const header = JSON.parse(new TextDecoder().decode(bytes.subarray(12, 12 + jsonLength)));
    const binaryStart = (12 + jsonLength + 7) & ~7;

    const section = (name: string, Type: any): any => {
        const entry = header.sections[name];
        const offset = binaryStart + entry[0];
        const count = entry[1];
        const byteLength = count * Type.BYTES_PER_ELEMENT;
        if (offset + byteLength > bytes.length) {
            throw new Error("Arquivo .ifcgeo incompleto (seção " + name + ").");
        }
        const absolute = bytes.byteOffset + offset;
        if (absolute % Type.BYTES_PER_ELEMENT === 0) {
            return new Type(bytes.buffer, absolute, count);
        }
        return new Type(bytes.slice(offset, offset + byteLength).buffer);
    };

    return {
        header,
        gInts: section("gInts", Uint32Array),
        gFloats: section("gFloats", Float64Array),
        positions: section("positions", Uint16Array),
        normals: section("normals", Int8Array),
        indices16: section("indices16", Uint16Array),
        indices32: section("indices32", Uint32Array),
        pRot: section("pRot", Float32Array),
        pTrans: section("pTrans", Float64Array),
        pInts: section("pInts", Uint32Array)
    };
}

export function looksLikeHtml(bytes: Uint8Array): boolean {
    return /^\s*(<!doctype html|<html|<\?xml)/i.test(headText(bytes, 256));
}

/** Assinatura barata para detectar troca de modelo sem decodificar tudo. */
export function signatureOf(chunks: string[]): string {
    let hash = 0x811c9dc5;
    let total = 0;
    const mix = (text: string): void => {
        for (let k = 0; k < text.length; k++) {
            hash ^= text.charCodeAt(k);
            hash = Math.imul(hash, 0x01000193);
        }
    };
    for (const chunk of chunks) {
        total += chunk.length;
        mix(chunk.slice(0, 32));
        mix(chunk.slice(-32));
        mix(String(chunk.length));
    }
    return chunks.length + ":" + total + ":" + (hash >>> 0).toString(16);
}

/** Decodifica \X2\....\X0\ e \X\hh dos textos STEP (acentos em nomes). */
export function decodeIfcString(value: string): string {
    if (!value) {
        return "";
    }
    return value
        .replace(/\\X2\\([0-9A-F]+)\\X0\\/gi, (_m: string, hex: string): string => {
            let out = "";
            for (let i = 0; i + 4 <= hex.length; i += 4) {
                out += String.fromCharCode(parseInt(hex.substr(i, 4), 16));
            }
            return out;
        })
        .replace(/\\X\\([0-9A-F]{2})/gi, (_m: string, hex: string): string =>
            String.fromCharCode(parseInt(hex, 16))
        );
}

/** Lê o texto da medida de destaque: "*" = tudo, "#a,b,c" = lista. */
export function parseHighlightIds(raw: string | null): string[] | null {
    if (raw === null || raw === undefined) {
        return null;
    }
    const text = String(raw).trim();
    if (!text.startsWith("#")) {
        return null;
    }
    return text
        .slice(1)
        .split(/[,;|\s]+/)
        .map((s: string): string => s.trim())
        .filter((s: string): boolean => s.length > 0);
}

async function runDecompression(bytes: Uint8Array, format: string): Promise<Uint8Array> {
    const DS: any = (globalThis as any).DecompressionStream;
    const stream = new Blob([bytes as any]).stream().pipeThrough(new DS(format));
    const buffer = await new Response(stream as any).arrayBuffer();
    return new Uint8Array(buffer);
}

/** Aceita IFC puro, GZip (Compression.GZip) ou Deflate (Compression.Deflate). */
export async function inflateIfNeeded(bytes: Uint8Array): Promise<Uint8Array> {
    if (looksLikeIfc(bytes) || isIfcGeo(bytes)) {
        return bytes;
    }
    if (bytes.length > 2 && bytes[0] === 0x50 && bytes[1] === 0x4b) {
        throw new Error("O arquivo parece ser .ifczip. Use o .ifc sem compactação ZIP.");
    }
    if (looksLikeHtml(bytes)) {
        throw new Error(
            "O conteúdo recebido é uma página HTML (provavelmente a tela de login do SharePoint), não um IFC."
        );
    }
    if (typeof (globalThis as any).DecompressionStream !== "function") {
        throw new Error(
            "Este ambiente não tem descompressão nativa. Remova o Binary.Compress da consulta do Power Query."
        );
    }
    const formats = bytes[0] === 0x1f && bytes[1] === 0x8b
        ? ["gzip"]
        : ["deflate-raw", "deflate"];
    let lastError: unknown = null;
    for (const format of formats) {
        try {
            const out = await runDecompression(bytes, format);
            if (looksLikeIfc(out) || isIfcGeo(out)) {
                return out;
            }
            lastError = new Error("O conteúdo descomprimido não é IFC nem .ifcgeo.");
        } catch (error) {
            lastError = error;
        }
    }
    throw new Error(
        "Não foi possível descomprimir os blocos do modelo (" + String(lastError) + "). " +
        "Confira se a coluna de índice está no visual e se os blocos estão completos."
    );
}

function nextFrame(): Promise<void> {
    return new Promise<void>((resolve: () => void): void => {
        setTimeout(resolve, 16);
    });
}

// ---------------------------------------------------------------------------
// Visual
// ---------------------------------------------------------------------------

export class Visual implements IVisual {
    private host: IVisualHost;
    private events: any;
    private settings: Settings = { ...DEFAULT_SETTINGS };

    // DOM
    private root: HTMLDivElement;
    private canvas: HTMLCanvasElement;
    private toolbar: HTMLDivElement;
    private uploadButton: HTMLButtonElement;
    private status: HTMLDivElement;
    private landing: HTMLDivElement;
    private info: HTMLDivElement;
    private fileInput: HTMLInputElement;

    // three.js
    private scene: Scene;
    private camera: PerspectiveCamera;
    private renderer: WebGLRenderer;
    private controls: OrbitControls;
    private grid: GridHelper;
    private raycaster = new Raycaster();
    private pointer = new Vector2();
    private batchMaterials: Material[];
    private selectionMaterial: MeshBasicMaterial;
    private overlay: Mesh | null = null;

    // IFC
    private apiPromise: Promise<IfcAPI> | null = null;
    private api: IfcAPI | null = null;
    private wasmObjectUrl = "";
    private models = new Map<string, LoadedModel>();
    private origin: Vector3 | null = null;

    // Estado
    private pendingData: ParsedData | null = null;
    private queue: Promise<void> = Promise.resolve();
    private loadedDirectUrl = "";
    private highlight: Set<string> | null = null;
    private lastHighlightRaw: string | null | undefined = undefined;
    private lastTimings = "";
    private selected = new Set<string>();
    private appliedIsolate = DEFAULT_SETTINGS.isolate;
    private downX = 0;
    private downY = 0;
    private renderRequested = false;
    private frameId = 0;
    private disposed = false;

    constructor(options: VisualConstructorOptions) {
        this.host = options.host;
        this.events = (options.host as any).eventService;

        this.buildDom(options.element);
        this.buildScene();
        this.attachEvents();
        this.showLanding(
            "IFC Viewer 3D",
            "Adicione os campos Modelo, Índice do bloco e Dados do bloco (tabela do Power Query), " +
            "informe uma URL direta no painel de formatação ou use Abrir IFC."
        );
        this.requestRender();
    }

    // -----------------------------------------------------------------------
    // Ciclo de vida do Power BI
    // -----------------------------------------------------------------------

    public update(options: VisualUpdateOptions): void {
        if (this.events && this.events.renderingStarted) {
            this.events.renderingStarted(options);
        }

        try {
            const dataView: DataView | undefined =
                options.dataViews && options.dataViews.length > 0
                    ? options.dataViews[0]
                    : undefined;

            this.readSettings(dataView);
            this.applyAppearance();
            this.resize(options.viewport.width, options.viewport.height);

            // Busca os demais segmentos antes de montar o modelo.
            const metadata: any = dataView ? dataView.metadata : null;
            if (metadata && metadata.segment) {
                const requested = this.host.fetchMoreData(true);
                if (requested) {
                    const rows = dataView.table && dataView.table.rows
                        ? dataView.table.rows.length
                        : 0;
                    this.setStatus("Recebendo blocos do modelo... " + rows + " linhas");
                    return;
                }
            }

            this.pendingData = this.parseDataView(dataView);
            this.enqueue((): Promise<void> => this.synchronize());
        } catch (error) {
            this.showError("Falha ao ler os dados do Power BI.", error);
        } finally {
            if (this.events && this.events.renderingFinished) {
                this.events.renderingFinished(options);
            }
        }
    }

    public getFormattingModel(): FormattingModel {
        const s = this.settings;
        const text = (uid: string, name: string, obj: string, prop: string, value: string, placeholder: string): any => ({
            uid,
            displayName: name,
            control: {
                type: "TextInput",
                properties: { descriptor: { objectName: obj, propertyName: prop }, value, placeholder }
            }
        });
        const toggle = (uid: string, name: string, obj: string, prop: string, value: boolean): any => ({
            uid,
            displayName: name,
            control: {
                type: "ToggleSwitch",
                properties: { descriptor: { objectName: obj, propertyName: prop }, value }
            }
        });
        const color = (uid: string, name: string, obj: string, prop: string, value: string): any => ({
            uid,
            displayName: name,
            control: {
                type: "ColorPicker",
                properties: { descriptor: { objectName: obj, propertyName: prop }, value: { value } }
            }
        });
        const numeric = (uid: string, name: string, obj: string, prop: string, value: number): any => ({
            uid,
            displayName: name,
            control: {
                type: "NumUpDown",
                properties: { descriptor: { objectName: obj, propertyName: prop }, value }
            }
        });

        const model: any = {
            cards: [
                {
                    uid: "card_model",
                    displayName: "Modelo IFC",
                    groups: [{
                        uid: "group_model",
                        displayName: "Origem",
                        slices: [
                            text("model_directUrl", "URL direta (opcional, exige CORS)", "model", "directUrl", s.directUrl, "https://..."),
                            text("model_wasmPath", "Pasta do WASM (vazio = embutido)", "model", "wasmPath", s.wasmPath, "vazio = embutido"),
                            toggle("model_allowUpload", "Permitir abrir arquivo local", "model", "allowUpload", s.allowUpload)
                        ]
                    }]
                },
                {
                    uid: "card_appearance",
                    displayName: "Aparência",
                    groups: [{
                        uid: "group_appearance",
                        displayName: "Cena",
                        slices: [
                            color("appearance_backgroundColor", "Cor de fundo", "appearance", "backgroundColor", s.backgroundColor),
                            toggle("appearance_showGrid", "Mostrar grade", "appearance", "showGrid", s.showGrid),
                            toggle("appearance_showToolbar", "Mostrar barra de ferramentas", "appearance", "showToolbar", s.showToolbar)
                        ]
                    }]
                },
                {
                    uid: "card_highlight",
                    displayName: "Destaque e seleção",
                    groups: [{
                        uid: "group_highlight",
                        displayName: "Destaque",
                        slices: [
                            toggle("highlight_isolate", "Ocultar elementos fora do filtro", "highlight", "isolate", s.isolate),
                            numeric("highlight_ghostOpacity", "Opacidade dos demais (0 a 1)", "highlight", "ghostOpacity", s.ghostOpacity),
                            color("highlight_selectionColor", "Cor da seleção", "highlight", "selectionColor", s.selectionColor)
                        ]
                    }]
                },
                {
                    uid: "card_interaction",
                    displayName: "Filtro cruzado",
                    groups: [{
                        uid: "group_interaction",
                        displayName: "Clique no 3D filtra",
                        slices: [
                            text("interaction_filterTable", "Tabela de elementos", "interaction", "filterTable", s.filterTable, "ElementosIFC"),
                            text("interaction_filterColumn", "Coluna GlobalId", "interaction", "filterColumn", s.filterColumn, "GlobalId")
                        ]
                    }]
                }
            ]
        };
        return model as FormattingModel;
    }

    public destroy(): void {
        this.disposed = true;
        cancelAnimationFrame(this.frameId);
        this.controls.dispose();
        for (const key of Array.from(this.models.keys())) {
            this.unloadModel(key);
        }
        this.clearOverlay();
        this.batchMaterials.forEach((m: Material): void => m.dispose());
        this.selectionMaterial.dispose();
        this.renderer.dispose();
        if (this.wasmObjectUrl) {
            URL.revokeObjectURL(this.wasmObjectUrl);
        }
    }

    // -----------------------------------------------------------------------
    // DOM e cena
    // -----------------------------------------------------------------------

    private buildDom(element: HTMLElement): void {
        this.root = document.createElement("div");
        this.root.className = "ifc-root";

        this.canvas = document.createElement("canvas");
        this.canvas.className = "ifc-canvas";
        this.canvas.tabIndex = 0;

        this.toolbar = document.createElement("div");
        this.toolbar.className = "ifc-toolbar";

        this.fileInput = document.createElement("input");
        this.fileInput.className = "ifc-file";
        this.fileInput.type = "file";
        this.fileInput.accept = ".ifc,.ifcgeo";

        this.uploadButton = this.createButton("Abrir IFC", (): void => this.fileInput.click());
        this.toolbar.appendChild(this.uploadButton);
        this.toolbar.appendChild(this.createButton("Enquadrar", (): void => this.fitAll()));
        this.toolbar.appendChild(this.createButton("Limpar seleção", (): void => {
            void this.clearSelection();
        }));
        this.toolbar.appendChild(this.fileInput);

        this.status = document.createElement("div");
        this.status.className = "ifc-status";

        this.info = document.createElement("div");
        this.info.className = "ifc-info";
        this.info.style.display = "none";

        this.landing = document.createElement("div");
        this.landing.className = "ifc-landing";

        this.root.appendChild(this.canvas);
        this.root.appendChild(this.toolbar);
        this.root.appendChild(this.info);
        this.root.appendChild(this.status);
        this.root.appendChild(this.landing);
        element.appendChild(this.root);
    }

    private buildScene(): void {
        this.scene = new Scene();
        this.scene.background = new Color(this.settings.backgroundColor);

        this.camera = new PerspectiveCamera(50, 1, 0.1, 100000);
        this.camera.position.set(20, 15, 20);

        this.renderer = new WebGLRenderer({ canvas: this.canvas, antialias: true, alpha: false });
        this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));

        this.controls = new OrbitControls(this.camera, this.canvas);
        this.controls.enableDamping = true;
        this.controls.dampingFactor = 0.12;
        this.controls.screenSpacePanning = true;
        this.controls.addEventListener("change", this.requestRender);

        this.scene.add(new AmbientLight(0xffffff, 0.75));
        const sun = new DirectionalLight(0xffffff, 0.75);
        sun.position.set(1, 2, 1.5);
        this.scene.add(sun);
        const fill = new DirectionalLight(0xffffff, 0.3);
        fill.position.set(-1.5, 0.5, -1);
        this.scene.add(fill);

        this.grid = new GridHelper(100, 20, 0x8a8a8a, 0xd0d0d0);
        this.scene.add(this.grid);

        this.batchMaterials = [
            new MeshLambertMaterial({ vertexColors: true, side: DoubleSide }),
            new MeshLambertMaterial({
                vertexColors: true, side: DoubleSide, transparent: true, opacity: 0.35, depthWrite: false
            }),
            new MeshLambertMaterial({
                color: 0x9aa4ae, side: DoubleSide, transparent: true,
                opacity: this.settings.ghostOpacity, depthWrite: false
            })
        ];

        this.selectionMaterial = new MeshBasicMaterial({
            color: new Color(this.settings.selectionColor),
            side: DoubleSide,
            transparent: true,
            opacity: 0.85,
            depthWrite: false,
            polygonOffset: true,
            polygonOffsetFactor: -2,
            polygonOffsetUnits: -2
        });
    }

    private attachEvents(): void {
        this.fileInput.addEventListener("change", (): void => {
            const files = this.fileInput.files;
            if (!files || files.length === 0) {
                return;
            }
            const file = files[0];
            this.fileInput.value = "";
            this.enqueue((): Promise<void> => this.loadLocalFile(file));
        });

        this.canvas.addEventListener("pointerdown", (event: PointerEvent): void => {
            this.downX = event.clientX;
            this.downY = event.clientY;
        });

        this.canvas.addEventListener("pointerup", (event: PointerEvent): void => {
            const dx = event.clientX - this.downX;
            const dy = event.clientY - this.downY;
            if (dx * dx + dy * dy <= 16 && event.button === 0) {
                this.pick(event);
            }
        });
    }

    private createButton(label: string, action: () => void): HTMLButtonElement {
        const button = document.createElement("button");
        button.className = "ifc-button";
        button.type = "button";
        button.textContent = label;
        button.addEventListener("click", action);
        return button;
    }

    // -----------------------------------------------------------------------
    // Configurações
    // -----------------------------------------------------------------------

    private readSettings(dataView: DataView | undefined): void {
        const objects: any = dataView && dataView.metadata && dataView.metadata.objects
            ? dataView.metadata.objects
            : {};

        const get = (obj: string, prop: string, fallback: any): any => {
            const group = objects[obj];
            if (!group || group[prop] === undefined || group[prop] === null) {
                return fallback;
            }
            const value = group[prop];
            if (value && value.solid && value.solid.color) {
                return value.solid.color;
            }
            return value;
        };

        const d = DEFAULT_SETTINGS;
        const opacity = Number(get("highlight", "ghostOpacity", d.ghostOpacity));

        this.settings = {
            wasmPath: String(get("model", "wasmPath", d.wasmPath) || "").trim(),
            directUrl: String(get("model", "directUrl", d.directUrl) || "").trim(),
            allowUpload: Boolean(get("model", "allowUpload", d.allowUpload)),
            backgroundColor: String(get("appearance", "backgroundColor", d.backgroundColor)),
            showGrid: Boolean(get("appearance", "showGrid", d.showGrid)),
            showToolbar: Boolean(get("appearance", "showToolbar", d.showToolbar)),
            isolate: Boolean(get("highlight", "isolate", d.isolate)),
            ghostOpacity: isFinite(opacity) ? Math.min(1, Math.max(0, opacity)) : d.ghostOpacity,
            selectionColor: String(get("highlight", "selectionColor", d.selectionColor)),
            filterTable: String(get("interaction", "filterTable", d.filterTable) || "").trim(),
            filterColumn: String(get("interaction", "filterColumn", d.filterColumn) || "").trim()
        };
    }

    private applyAppearance(): void {
        const s = this.settings;
        this.scene.background = new Color(s.backgroundColor);
        this.grid.visible = s.showGrid;
        this.toolbar.style.display = s.showToolbar ? "flex" : "none";
        this.uploadButton.style.display = s.allowUpload ? "inline-block" : "none";

        const ghost = this.batchMaterials[MAT_GHOST] as MeshLambertMaterial;
        ghost.opacity = s.ghostOpacity;
        this.selectionMaterial.color = new Color(s.selectionColor);

        // A troca entre "fantasma" e "ocultar" exige reordenar índices.
        if (s.isolate !== this.appliedIsolate) {
            this.appliedIsolate = s.isolate;
            this.rebuildAllBatches();
        }
        this.requestRender();
    }

    // -----------------------------------------------------------------------
    // Leitura do DataView (tabela de blocos do Power Query)
    // -----------------------------------------------------------------------

    private parseDataView(dataView: DataView | undefined): ParsedData {
        const result: ParsedData = { models: new Map(), highlightRaw: null, warnings: [] };
        const table: any = dataView ? dataView.table : null;
        if (!table || !table.columns || !table.rows) {
            return result;
        }

        const roleIndex = (role: string): number =>
            table.columns.findIndex((c: any): boolean => Boolean(c.roles && c.roles[role]));

        const iName = roleIndex("modelName");
        const iIndex = roleIndex("chunkIndex");
        const iData = roleIndex("chunkData");
        const iHighlight = roleIndex("highlightIds");

        // Medida de destaque: primeira linha com "#..." ou "*".
        if (iHighlight >= 0) {
            for (const row of table.rows) {
                const value = row[iHighlight];
                if (typeof value === "string" && (value.startsWith("#") || value === "*")) {
                    result.highlightRaw = value === "*" ? null : value;
                    break;
                }
            }
        }

        if (iData < 0) {
            return result;
        }

        if (iIndex < 0) {
            result.warnings.push("Campo 'Índice do bloco' ausente: a ordem dos blocos pode ficar errada.");
        }

        const groups = new Map<string, { order: number; data: string }[]>();
        table.rows.forEach((row: any[], rowNumber: number): void => {
            const data = row[iData];
            if (data === null || data === undefined || data === "") {
                return;
            }
            const label = iName >= 0 && row[iName] !== null && row[iName] !== undefined
                ? String(row[iName])
                : "Modelo";
            const order = iIndex >= 0 ? Number(row[iIndex]) : rowNumber;
            if (!groups.has(label)) {
                groups.set(label, []);
            }
            groups.get(label).push({ order, data: String(data) });
        });

        groups.forEach((parts: { order: number; data: string }[], label: string): void => {
            parts.sort((a: { order: number }, b: { order: number }): number => a.order - b.order);
            const chunks: string[] = [];
            let last = Number.NaN;
            for (const part of parts) {
                if (part.order === last) {
                    continue; // linha duplicada
                }
                if (!Number.isNaN(last) && iIndex >= 0 && part.order !== last + 1) {
                    result.warnings.push("Blocos faltando no modelo '" + label + "' (índice " + (last + 1) + ").");
                }
                chunks.push(part.data);
                last = part.order;
            }
            const key = "data:" + label;
            result.models.set(key, { key, label, chunks, signature: signatureOf(chunks) });
        });

        return result;
    }

    // -----------------------------------------------------------------------
    // Sincronização (fila serial: nunca dois carregamentos ao mesmo tempo)
    // -----------------------------------------------------------------------

    private enqueue(task: () => Promise<void>): void {
        this.queue = this.queue
            .then(task)
            .catch((error: unknown): void => this.showError("Erro ao processar o modelo.", error));
    }

    private async synchronize(): Promise<void> {
        const data = this.pendingData;
        if (!data || this.disposed) {
            return;
        }

        let changed = false;
        const errors: string[] = [];

        // 1) Remove modelos de dados que saíram do filtro ou mudaram.
        const now = Date.now();
        const timings: string[] = [];

        // 1) Obras que saíram do filtro ficam ocultas (cache); as que mudaram são recarregadas.
        for (const [key, model] of Array.from(this.models.entries())) {
            if (key === MANUAL_KEY) {
                continue;
            }
            const desired = data.models.get(key);
            if (desired && desired.signature !== model.signature) {
                this.unloadModel(key);
                changed = true;
            } else if (!desired && model.visible) {
                this.setModelVisible(model, false);
                changed = true;
            }
        }

        // 2) Mostra as que estão em cache e carrega as novas.
        for (const desired of Array.from(data.models.values())) {
            const cached = this.models.get(desired.key);
            if (cached) {
                cached.lastUsed = now;
                if (!cached.visible) {
                    this.setModelVisible(cached, true);
                    timings.push(desired.label + ": cache");
                    changed = true;
                }
                continue;
            }
            try {
                this.setStatus("Montando " + desired.label + " (" + desired.chunks.length + " blocos)...");
                await nextFrame();
                const t0 = performance.now();
                const packed = base64ToBytes(desired.chunks.join(""));
                const bytes = await inflateIfNeeded(packed);
                const t1 = performance.now();
                await this.loadModelFromBytes(desired.key, desired.label, bytes, desired.signature);
                const t2 = performance.now();
                const loaded = this.models.get(desired.key);
                timings.push(
                    desired.label + ": " + (loaded && loaded.source === "ifcgeo" ? "otimizado" : "IFC") +
                    ", descompactar " + this.seconds(t1 - t0) + " + montar " + this.seconds(t2 - t1)
                );
                changed = true;
            } catch (error) {
                console.error(error);
                errors.push(desired.label + ": " + this.errorText(error));
            }
        }

        this.evictHiddenModels();
        this.lastTimings = timings.join(" | ");

        // 3) URL direta configurada no painel.
        const url = this.settings.directUrl;
        if (url !== this.loadedDirectUrl) {
            this.loadedDirectUrl = url;
            if (url) {
                try {
                    await this.loadFromUrl(url);
                    changed = true;
                } catch (error) {
                    console.error(error);
                    errors.push("URL direta: " + this.errorText(error));
                }
            }
        }

        if (changed) {
            this.pruneSelection();
            this.fitAll();
        }

        await this.applyHighlight(data.highlightRaw);

        // 4) Estado final na tela.
        if (this.visibleModels().length === 0) {
            if (errors.length > 0) {
                this.showLanding("Erro ao carregar IFC", errors.join("\n"));
            } else {
                this.showLanding(
                    "IFC Viewer 3D",
                    "Nenhum modelo nos dados. Adicione Modelo, Índice do bloco e Dados do bloco, " +
                    "ou use Abrir IFC."
                );
            }
            this.setStatus(errors.length ? errors[0] : "Aguardando modelo IFC");
            return;
        }

        this.hideLanding();
        const warnings = data.warnings.concat(errors);
        this.setStatus(warnings.length ? "Atenção: " + warnings.join(" | ") : this.summaryText());
        this.requestRender();
    }

    private summaryText(): string {
        let elements = 0;
        const labels: string[] = [];
        this.visibleModels().forEach((m: LoadedModel): void => {
            elements += m.elementKeys.length;
            labels.push(m.label);
        });
        let text = labels.join(", ") + " | " + elements + " elementos";
        if (this.highlight) {
            text += " | " + this.highlight.size + " em destaque";
        }
        if (this.lastTimings) {
            text += " | " + this.lastTimings;
        }
        return text;
    }

    private seconds(ms: number): string {
        return (ms / 1000).toLocaleString("pt-BR", { maximumFractionDigits: 1, minimumFractionDigits: 1 }) + " s";
    }

    private visibleModels(): LoadedModel[] {
        return Array.from(this.models.values()).filter((m: LoadedModel): boolean => m.visible);
    }

    private setModelVisible(model: LoadedModel, visible: boolean): void {
        if (model.visible === visible) {
            return;
        }
        model.visible = visible;
        for (const batch of model.batches) {
            if (visible) {
                this.scene.add(batch.mesh);
            } else {
                this.scene.remove(batch.mesh);
            }
        }
    }

    /** Descarta modelos ocultos mais antigos quando a memória passa do orçamento. */
    private evictHiddenModels(): void {
        let total = 0;
        this.models.forEach((m: LoadedModel): void => {
            total += m.vertexCount;
        });
        const hidden = Array.from(this.models.values())
            .filter((m: LoadedModel): boolean => !m.visible)
            .sort((a: LoadedModel, b: LoadedModel): number => a.lastUsed - b.lastUsed);
        for (const model of hidden) {
            if (total <= MAX_CACHED_VERTICES) {
                break;
            }
            total -= model.vertexCount;
            this.unloadModel(model.key);
        }
    }

    // -----------------------------------------------------------------------
    // Carregamento manual
    // -----------------------------------------------------------------------

    private async loadLocalFile(file: File): Promise<void> {
        try {
            this.setStatus("Lendo " + file.name + "...");
            await nextFrame();
            const bytes = await inflateIfNeeded(new Uint8Array(await file.arrayBuffer()));
            this.unloadModel(MANUAL_KEY);
            await this.loadModelFromBytes(MANUAL_KEY, file.name, bytes, "file:" + file.name + ":" + file.size);
            this.pruneSelection();
            this.lastHighlightRaw = undefined;
            this.fitAll();
            this.hideLanding();
            this.setStatus(this.summaryText());
        } catch (error) {
            this.showError("Não foi possível abrir " + file.name + ".", error);
        }
    }

    private async loadFromUrl(url: string): Promise<void> {
        if (/sharepoint\.com|onedrive|1drv\.ms/i.test(url)) {
            console.warn(
                "Links do SharePoint/OneDrive exigem login e não liberam CORS para visuais. " +
                "Use o modo Power Query (campos Modelo/Índice/Dados)."
            );
        }
        this.setStatus("Baixando IFC da URL...");
        const response = await fetch(url, { credentials: "omit" });
        if (!response.ok) {
            throw new Error("HTTP " + response.status + " ao baixar a URL.");
        }
        const bytes = await inflateIfNeeded(new Uint8Array(await response.arrayBuffer()));
        this.unloadModel(MANUAL_KEY);
        const name = decodeURIComponent(url.split("?")[0].split("/").pop() || "URL");
        await this.loadModelFromBytes(MANUAL_KEY, name, bytes, "url:" + url);
    }

    // -----------------------------------------------------------------------
    // web-ifc
    // -----------------------------------------------------------------------

    private ensureApi(): Promise<IfcAPI> {
        if (this.apiPromise) {
            return this.apiPromise;
        }
        this.apiPromise = (async (): Promise<IfcAPI> => {
            const api = new IfcAPI();
            const custom = this.settings.wasmPath;

            if (custom) {
                const base = custom.endsWith("/") ? custom : custom + "/";
                api.SetWasmPath(base, true);
                await api.Init(undefined, true);
            } else {
                if (!WEB_IFC_WASM_BASE64) {
                    throw new Error(
                        "WASM não embutido. Gere o pacote com 'npm run package' (executa scripts/embed-wasm.js)."
                    );
                }
                const wasmBytes = base64ToBytes(WEB_IFC_WASM_BASE64);
                this.wasmObjectUrl = URL.createObjectURL(
                    new Blob([wasmBytes as any], { type: "application/wasm" })
                );
                const wasmUrl = this.wasmObjectUrl;
                await api.Init(
                    (path: string, prefix: string): string => (path.endsWith(".wasm") ? wasmUrl : prefix + path),
                    true
                );
            }
            this.api = api;
            console.info("web-ifc " + WEB_IFC_VERSION + " inicializado.");
            return api;
        })();

        // Se falhar, permite nova tentativa (ex.: usuário corrige a pasta do WASM).
        this.apiPromise.catch((): void => {
            this.apiPromise = null;
        });
        return this.apiPromise;
    }

    private async loadModelFromBytes(key: string, label: string, bytes: Uint8Array, signature: string): Promise<void> {
        // Caminho rápido: geometria pré-processada, sem web-ifc/WASM.
        if (isIfcGeo(bytes)) {
            this.setStatus("Montando " + label + " (otimizado)...");
            await nextFrame();
            const data = parseIfcGeo(bytes);
            const built = this.buildFromIfcGeo(data, key);
            this.registerModel(key, label, signature, -1, built.batches, built.info, "ifcgeo");
            return;
        }

        const api = await this.ensureApi();

        this.setStatus("Processando IFC de " + label + " (converta para .ifcgeo para abrir mais rápido)...");
        await nextFrame();

        const modelID = api.OpenModel(bytes, { COORDINATE_TO_ORIGIN: false, CIRCLE_SEGMENTS: 12 } as any);
        if (modelID === undefined || modelID === null || modelID < 0) {
            throw new Error("O web-ifc não conseguiu abrir o arquivo.");
        }

        let batches: Batch[];
        try {
            batches = this.extractGeometry(api, modelID, key);
        } catch (error) {
            api.CloseModel(modelID);
            throw error;
        }

        this.registerModel(key, label, signature, modelID, batches, null, "ifc");
    }

    private registerModel(
        key: string,
        label: string,
        signature: string,
        modelID: number,
        batches: Batch[],
        info: Map<string, ElementInfo> | null,
        source: "ifc" | "ifcgeo"
    ): void {
        const keys = new Set<string>();
        let vertexCount = 0;
        for (const batch of batches) {
            this.scene.add(batch.mesh);
            vertexCount += (batch.geometry.getAttribute("position") as BufferAttribute).array.length / 3;
            for (const element of batch.elements) {
                keys.add(element.key);
            }
        }

        const keyToGlobal = new Map<string, string>();
        if (info) {
            info.forEach((value: ElementInfo, elementKey: string): void => {
                if (value.globalId) {
                    keyToGlobal.set(elementKey, value.globalId);
                }
            });
        }

        this.models.set(key, {
            key,
            label,
            signature,
            modelID,
            batches,
            elementKeys: Array.from(keys),
            keyToGlobal,
            globalIndexed: info !== null,
            info,
            visible: true,
            lastUsed: Date.now(),
            vertexCount,
            source
        });

        // Força recalcular o destaque com o novo modelo.
        this.lastHighlightRaw = undefined;
        for (const batch of batches) {
            this.rebuildBatch(batch);
        }
    }

    /**
     * Expande o .ifcgeo (geometrias únicas + instâncias) nos mesmos lotes do
     * caminho IFC. Cada geometria única é decodificada uma só vez.
     */
    private buildFromIfcGeo(
        data: IfcGeoData,
        modelKey: string
    ): { batches: Batch[]; info: Map<string, ElementInfo> } {
        const meta = data.header.meta;
        const geometryCount = data.gInts.length / 5;
        const decoded: Float64Array[] = new Array(geometryCount);

        const vertexData = (gi: number): Float64Array => {
            const cached = decoded[gi];
            if (cached) {
                return cached;
            }
            const vertexCount = data.gInts[gi * 5];
            const offset = data.gInts[gi * 5 + 2] * 3;
            const f = gi * 6;
            const minX = data.gFloats[f], minY = data.gFloats[f + 1], minZ = data.gFloats[f + 2];
            const sx = data.gFloats[f + 3], sy = data.gFloats[f + 4], sz = data.gFloats[f + 5];
            const out = new Float64Array(vertexCount * 6);
            for (let v = 0; v < vertexCount; v++) {
                const s = offset + v * 3;
                const o = v * 6;
                out[o] = minX + data.positions[s] * sx;
                out[o + 1] = minY + data.positions[s + 1] * sy;
                out[o + 2] = minZ + data.positions[s + 2] * sz;
                out[o + 3] = data.normals[s] / 127;
                out[o + 4] = data.normals[s + 1] / 127;
                out[o + 5] = data.normals[s + 2] / 127;
            }
            decoded[gi] = out;
            return out;
        };

        const indexData = (gi: number): Uint16Array | Uint32Array => {
            const count = data.gInts[gi * 5 + 1];
            const offset = data.gInts[gi * 5 + 3];
            return data.gInts[gi * 5 + 4]
                ? data.indices32.subarray(offset, offset + count)
                : data.indices16.subarray(offset, offset + count);
        };

        const batches: Batch[] = [];
        let builder = new BatchBuilder();
        const instances = data.pInts.length / 3;
        const transform = new Array<number>(16);
        const color = { x: 0, y: 0, z: 0, w: 1 };
        const pg = { flatTransformation: transform, color };
        transform[3] = 0; transform[7] = 0; transform[11] = 0; transform[15] = 1;

        for (let p = 0; p < instances; p++) {
            const gi = data.pInts[p * 3];
            const ei = data.pInts[p * 3 + 1];
            const rgba = data.pInts[p * 3 + 2];
            const r = p * 9;
            transform[0] = data.pRot[r]; transform[1] = data.pRot[r + 1]; transform[2] = data.pRot[r + 2];
            transform[4] = data.pRot[r + 3]; transform[5] = data.pRot[r + 4]; transform[6] = data.pRot[r + 5];
            transform[8] = data.pRot[r + 6]; transform[9] = data.pRot[r + 7]; transform[10] = data.pRot[r + 8];
            transform[12] = data.pTrans[p * 3]; transform[13] = data.pTrans[p * 3 + 1]; transform[14] = data.pTrans[p * 3 + 2];
            color.x = (rgba & 255) / 255;
            color.y = ((rgba >>> 8) & 255) / 255;
            color.z = ((rgba >>> 16) & 255) / 255;
            color.w = ((rgba >>> 24) & 255) / 255;

            const vertexCount = data.gInts[gi * 5];
            if (!builder.isEmpty() && builder.vertexCount + vertexCount > MAX_BATCH_VERTICES) {
                batches.push(this.finishBatch(builder, modelKey));
                builder = new BatchBuilder();
            }
            const key = modelKey + "#" + meta.expressId[ei];
            this.appendPlacedGeometry(builder, key, pg, vertexData(gi), indexData(gi));
        }
        if (!builder.isEmpty()) {
            batches.push(this.finishBatch(builder, modelKey));
        }

        const info = new Map<string, ElementInfo>();
        const storeys: any[] = Array.isArray(meta.storeys) ? meta.storeys : [];
        const storeyIndex: number[] = Array.isArray(meta.storeyIndex) ? meta.storeyIndex : [];
        for (let i = 0; i < meta.expressId.length; i++) {
            const expressId = meta.expressId[i];
            const s = storeyIndex[i] >= 0 ? storeys[storeyIndex[i]] : null;
            info.set(modelKey + "#" + expressId, {
                expressId,
                globalId: meta.globalId[i] || "",
                type: meta.types[meta.typeIndex[i]] || "",
                name: meta.name[i] || "",
                storey: s && s.name ? String(s.name) : ""
            });
        }
        return { batches, info };
    }

    private extractGeometry(api: IfcAPI, modelID: number, modelKey: string): Batch[] {
        const batches: Batch[] = [];
        let builder = new BatchBuilder();

        api.StreamAllMeshes(modelID, (mesh: any): void => {
            const key = modelKey + "#" + mesh.expressID;
            const placed = mesh.geometries;
            const count = placed.size();

            for (let i = 0; i < count; i++) {
                const pg: any = placed.get(i);
                const geometry: any = api.GetGeometry(modelID, pg.geometryExpressID);
                try {
                    const vertices = api.GetVertexArray(geometry.GetVertexData(), geometry.GetVertexDataSize());
                    const indices = api.GetIndexArray(geometry.GetIndexData(), geometry.GetIndexDataSize());
                    if (!vertices || !indices || vertices.length === 0 || indices.length === 0) {
                        continue;
                    }
                    const vertexCount = vertices.length / 6;
                    if (!builder.isEmpty() && builder.vertexCount + vertexCount > MAX_BATCH_VERTICES) {
                        batches.push(this.finishBatch(builder, modelKey));
                        builder = new BatchBuilder();
                    }
                    this.appendPlacedGeometry(builder, key, pg, vertices, indices);
                } finally {
                    geometry.delete();
                }
            }
        });

        if (!builder.isEmpty()) {
            batches.push(this.finishBatch(builder, modelKey));
        }
        return batches;
    }

    /**
     * Aplica a matriz de posicionamento em precisão dupla e subtrai uma origem
     * comum, evitando tremulação com coordenadas georreferenciadas e mantendo
     * modelos federados alinhados entre si.
     */
    private appendPlacedGeometry(
        builder: BatchBuilder,
        key: string,
        pg: any,
        vertices: ArrayLike<number>,
        indices: ArrayLike<number>
    ): void {
        const t: number[] = pg.flatTransformation;
        if (!this.origin) {
            // Origem = posição real do primeiro vértice (em precisão dupla). Funciona
            // também quando a geometria já vem em coordenadas georreferenciadas.
            const x0 = vertices[0], y0 = vertices[1], z0 = vertices[2];
            this.origin = new Vector3(
                t[0] * x0 + t[4] * y0 + t[8] * z0 + t[12],
                t[1] * x0 + t[5] * y0 + t[9] * z0 + t[13],
                t[2] * x0 + t[6] * y0 + t[10] * z0 + t[14]
            );
        }
        const ox = this.origin.x;
        const oy = this.origin.y;
        const oz = this.origin.z;

        const vertexCount = vertices.length / 6;
        const base = builder.vertexCount;

        builder.positions.reserve(vertexCount * 3);
        builder.normals.reserve(vertexCount * 3);
        builder.colors.reserve(vertexCount * 3);

        const P = builder.positions.data;
        const N = builder.normals.data;
        const C = builder.colors.data;
        let p = builder.positions.length;

        const r = pg.color.x;
        const g = pg.color.y;
        const b = pg.color.z;
        const a = pg.color.w;

        for (let v = 0; v < vertexCount; v++) {
            const o = v * 6;
            const x = vertices[o];
            const y = vertices[o + 1];
            const z = vertices[o + 2];
            const nx = vertices[o + 3];
            const ny = vertices[o + 4];
            const nz = vertices[o + 5];

            P[p] = t[0] * x + t[4] * y + t[8] * z + t[12] - ox;
            P[p + 1] = t[1] * x + t[5] * y + t[9] * z + t[13] - oy;
            P[p + 2] = t[2] * x + t[6] * y + t[10] * z + t[14] - oz;

            const tx = t[0] * nx + t[4] * ny + t[8] * nz;
            const ty = t[1] * nx + t[5] * ny + t[9] * nz;
            const tz = t[2] * nx + t[6] * ny + t[10] * nz;
            const len = Math.sqrt(tx * tx + ty * ty + tz * tz) || 1;
            N[p] = tx / len;
            N[p + 1] = ty / len;
            N[p + 2] = tz / len;

            C[p] = r;
            C[p + 1] = g;
            C[p + 2] = b;
            p += 3;
        }
        builder.positions.length = p;
        builder.normals.length = p;
        builder.colors.length = p;

        builder.indices.reserve(indices.length);
        const I = builder.indices.data;
        const start = builder.indices.length;
        for (let k = 0; k < indices.length; k++) {
            I[start + k] = indices[k] + base;
        }
        builder.indices.length = start + indices.length;

        const glass = a < 0.99;
        const last = builder.elements.length > 0 ? builder.elements[builder.elements.length - 1] : null;
        if (last && last.key === key && last.glass === glass && last.start + last.count === start) {
            last.count += indices.length;
        } else {
            builder.elements.push({ key, start, count: indices.length, glass });
        }
    }

    private finishBatch(builder: BatchBuilder, modelKey: string): Batch {
        const geometry = new BufferGeometry();
        geometry.setAttribute("position", new BufferAttribute(builder.positions.toArray(), 3));
        geometry.setAttribute("normal", new BufferAttribute(builder.normals.toArray(), 3));
        geometry.setAttribute("color", new BufferAttribute(builder.colors.toArray(), 3));

        const baseIndex = builder.indices.toArray();
        const workIndex = new Uint32Array(baseIndex.length);
        workIndex.set(baseIndex);
        const indexAttr = new BufferAttribute(workIndex, 1);
        geometry.setIndex(indexAttr);
        geometry.computeBoundingBox();
        geometry.computeBoundingSphere();

        const mesh = new Mesh(geometry, this.batchMaterials);
        mesh.matrixAutoUpdate = false;
        mesh.updateMatrix();

        const batch: Batch = {
            modelKey,
            mesh,
            geometry,
            baseIndex,
            workIndex,
            indexAttr,
            elements: builder.elements,
            triOwner: new Int32Array(baseIndex.length / 3)
        };
        mesh.userData.batch = batch;
        return batch;
    }

    private unloadModel(key: string): void {
        const model = this.models.get(key);
        if (!model) {
            return;
        }
        for (const batch of model.batches) {
            this.scene.remove(batch.mesh);
            batch.geometry.dispose();
        }
        if (this.api && model.modelID >= 0) {
            try {
                this.api.CloseModel(model.modelID);
            } catch (error) {
                console.warn(error);
            }
        }
        this.models.delete(key);
        this.lastHighlightRaw = undefined;
        if (this.models.size === 0) {
            this.origin = null;
        }
    }

    // -----------------------------------------------------------------------
    // Estado visual: opaco / vidro / fantasma / oculto
    // -----------------------------------------------------------------------

    private rebuildAllBatches(): void {
        this.models.forEach((model: LoadedModel): void => {
            model.batches.forEach((batch: Batch): void => this.rebuildBatch(batch));
        });
    }

    /**
     * Reordena os índices do lote em grupos por material. Trocar o estado de
     * milhares de elementos custa só uma cópia de índices, sem recriar geometria.
     */
    private rebuildBatch(batch: Batch): void {
        const highlight = this.highlight;
        const isolate = this.settings.isolate;
        const buckets: number[][] = [[], [], []];

        batch.elements.forEach((element: BatchElement, i: number): void => {
            if (!highlight || highlight.has(element.key)) {
                buckets[element.glass ? MAT_GLASS : MAT_OPAQUE].push(i);
            } else if (!isolate) {
                buckets[MAT_GHOST].push(i);
            }
        });

        const geometry = batch.geometry;
        geometry.clearGroups();
        let offset = 0;

        for (let materialIndex = 0; materialIndex < 3; materialIndex++) {
            const start = offset;
            for (const i of buckets[materialIndex]) {
                const element = batch.elements[i];
                batch.workIndex.set(
                    batch.baseIndex.subarray(element.start, element.start + element.count),
                    offset
                );
                batch.triOwner.fill(i, offset / 3, (offset + element.count) / 3);
                offset += element.count;
            }
            if (offset > start) {
                geometry.addGroup(start, offset - start, materialIndex);
            }
        }

        batch.indexAttr.needsUpdate = true;
    }

    private async applyHighlight(raw: string | null): Promise<void> {
        if (raw === this.lastHighlightRaw) {
            return;
        }
        this.lastHighlightRaw = raw;

        const ids = parseHighlightIds(raw);
        if (ids === null) {
            this.highlight = null;
        } else {
            await this.ensureGlobalIndexes();
            const wanted = new Set<string>(ids);
            const set = new Set<string>();
            this.models.forEach((model: LoadedModel): void => {
                model.keyToGlobal.forEach((globalId: string, key: string): void => {
                    if (wanted.has(globalId)) {
                        set.add(key);
                    }
                });
            });
            this.highlight = set;
        }

        this.rebuildAllBatches();
        this.requestRender();
    }

    /** Mapeia expressID → GlobalId (só quando o destaque é usado). */
    private async ensureGlobalIndexes(): Promise<void> {
        if (!this.api) {
            return;
        }
        for (const model of Array.from(this.models.values())) {
            if (model.globalIndexed) {
                continue;
            }
            this.setStatus("Indexando GlobalIds de " + model.label + "...");
            const keys = model.elementKeys;
            for (let i = 0; i < keys.length; i++) {
                const key = keys[i];
                if (!model.keyToGlobal.has(key)) {
                    const globalId = this.readGlobalId(model, key);
                    if (globalId) {
                        model.keyToGlobal.set(key, globalId);
                    }
                }
                if (i % 3000 === 2999) {
                    await nextFrame();
                }
            }
            model.globalIndexed = true;
        }
    }

    private readGlobalId(model: LoadedModel, key: string): string {
        const cached = model.keyToGlobal.get(key);
        if (cached) {
            return cached;
        }
        if (!this.api || model.modelID < 0) {
            return "";
        }
        try {
            const line: any = this.api.GetLine(model.modelID, this.expressIdOf(key), false);
            const value = line && line.GlobalId ? (line.GlobalId.value !== undefined ? line.GlobalId.value : line.GlobalId) : "";
            const globalId = value ? String(value) : "";
            if (globalId) {
                model.keyToGlobal.set(key, globalId);
            }
            return globalId;
        } catch (error) {
            return "";
        }
    }

    private expressIdOf(key: string): number {
        return Number(key.slice(key.lastIndexOf("#") + 1));
    }

    private modelOf(key: string): LoadedModel | undefined {
        return this.models.get(key.slice(0, key.lastIndexOf("#")));
    }

    // -----------------------------------------------------------------------
    // Seleção por clique
    // -----------------------------------------------------------------------

    private pick(event: PointerEvent): void {
        const meshes: Mesh[] = [];
        this.visibleModels().forEach((m: LoadedModel): void => {
            m.batches.forEach((b: Batch): void => {
                meshes.push(b.mesh);
            });
        });
        if (meshes.length === 0) {
            return;
        }

        const rect = this.canvas.getBoundingClientRect();
        this.pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
        this.pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
        this.raycaster.setFromCamera(this.pointer, this.camera);

        const hits: any[] = this.raycaster.intersectObjects(meshes, false);
        const hit = hits.find((h: any): boolean =>
            h.face && h.face.materialIndex !== MAT_GHOST && h.faceIndex !== undefined && h.faceIndex !== null
        );
        const additive = event.ctrlKey || event.metaKey || event.shiftKey;

        if (!hit) {
            if (!additive) {
                void this.clearSelection();
            }
            return;
        }

        const batch: Batch = hit.object.userData.batch;
        const owner = batch.triOwner[hit.faceIndex];
        const element = batch.elements[owner];
        if (!element) {
            return;
        }
        this.selectElement(element.key, additive);
    }

    private selectElement(key: string, additive: boolean): void {
        if (additive) {
            if (this.selected.has(key)) {
                this.selected.delete(key);
            } else {
                this.selected.add(key);
            }
        } else if (this.selected.size === 1 && this.selected.has(key)) {
            this.selected.clear();
        } else {
            this.selected = new Set<string>([key]);
        }

        this.buildOverlay();
        this.showInfo(this.selected.has(key) ? key : null);
        this.pushFilter();
        this.requestRender();
    }

    private async clearSelection(): Promise<void> {
        this.selected.clear();
        this.buildOverlay();
        this.showInfo(null);
        this.pushFilter();
        this.requestRender();
    }

    /** Remove da seleção elementos de modelos que foram descarregados. */
    private pruneSelection(): void {
        let changed = false;
        Array.from(this.selected).forEach((key: string): void => {
            const owner = this.modelOf(key);
            if (!owner || !owner.visible) {
                this.selected.delete(key);
                changed = true;
            }
        });
        if (changed) {
            this.buildOverlay();
            this.showInfo(null);
            this.pushFilter();
        }
    }

    private pushFilter(): void {
        const table = this.settings.filterTable;
        const column = this.settings.filterColumn;
        if (!table || !column) {
            return;
        }

        const ids: string[] = [];
        this.selected.forEach((key: string): void => {
            const model = this.modelOf(key);
            const globalId = model ? this.readGlobalId(model, key) : "";
            if (globalId) {
                ids.push(globalId);
            }
        });

        try {
            if (ids.length === 0) {
                this.host.applyJsonFilter(null, "general", "filter", FILTER_REMOVE as any);
                return;
            }
            const filter: any = {
                $schema: "http://powerbi.com/product/schema#basic",
                target: { table, column },
                filterType: 1, // Basic
                operator: "In",
                values: ids,
                requireSingleSelection: false
            };
            this.host.applyJsonFilter(filter, "general", "filter", FILTER_MERGE as any);
        } catch (error) {
            console.warn("Falha ao aplicar filtro cruzado", error);
        }
    }

    private clearOverlay(): void {
        if (this.overlay) {
            this.scene.remove(this.overlay);
            this.overlay.geometry.dispose();
            this.overlay = null;
        }
    }

    /** Cópia leve dos triângulos selecionados, desenhada por cima. */
    private buildOverlay(): void {
        this.clearOverlay();
        if (this.selected.size === 0) {
            return;
        }

        const chunks: Float32Array[] = [];
        let total = 0;

        this.visibleModels().forEach((model: LoadedModel): void => {
            for (const batch of model.batches) {
                const positionAttr = batch.geometry.getAttribute("position") as BufferAttribute;
                const positions = positionAttr.array as Float32Array;
                for (const element of batch.elements) {
                    if (!this.selected.has(element.key)) {
                        continue;
                    }
                    const out = new Float32Array(element.count * 3);
                    for (let k = 0; k < element.count; k++) {
                        const vi = batch.baseIndex[element.start + k] * 3;
                        out[k * 3] = positions[vi];
                        out[k * 3 + 1] = positions[vi + 1];
                        out[k * 3 + 2] = positions[vi + 2];
                    }
                    chunks.push(out);
                    total += out.length;
                }
            }
        });

        if (total === 0) {
            return;
        }

        const merged = new Float32Array(total);
        let offset = 0;
        for (const chunk of chunks) {
            merged.set(chunk, offset);
            offset += chunk.length;
        }

        const geometry = new BufferGeometry();
        geometry.setAttribute("position", new BufferAttribute(merged, 3));
        this.overlay = new Mesh(geometry, this.selectionMaterial);
        this.overlay.renderOrder = 10;
        this.overlay.matrixAutoUpdate = false;
        this.scene.add(this.overlay);
    }

    private showInfo(key: string | null): void {
        while (this.info.firstChild) {
            this.info.removeChild(this.info.firstChild);
        }
        if (!key) {
            this.info.style.display = "none";
            if (this.models.size > 0) {
                this.setStatus(this.summaryText());
            }
            return;
        }

        const model = this.modelOf(key);
        if (!model) {
            this.info.style.display = "none";
            return;
        }
        const expressId = this.expressIdOf(key);
        const embedded = model.info ? model.info.get(key) : undefined;
        let line: any = null;
        if (!embedded && this.api && model.modelID >= 0) {
            try {
                line = this.api.GetLine(model.modelID, expressId, false);
            } catch (error) {
                line = null;
            }
        }

        const field = (name: string): string => {
            if (!line || !line[name]) {
                return "";
            }
            const raw = line[name].value !== undefined ? line[name].value : line[name];
            return decodeIfcString(String(raw));
        };

        let typeName = embedded ? embedded.type : "";
        try {
            const anyApi: any = this.api;
            if (line && typeof anyApi.GetNameFromTypeCode === "function") {
                typeName = anyApi.GetNameFromTypeCode(line.type);
            }
        } catch (error) {
            typeName = "";
        }

        const rows: [string, string][] = [
            ["Modelo", model.label],
            ["Tipo IFC", typeName],
            ["Nome", embedded ? embedded.name : field("Name")],
            ["Pavimento", embedded ? embedded.storey : ""],
            ["Tipo", field("ObjectType")],
            ["Tag", field("Tag")],
            ["GlobalId", this.readGlobalId(model, key)],
            ["Express ID", String(expressId)]
        ];

        for (const [label, value] of rows) {
            if (!value) {
                continue;
            }
            const row = document.createElement("div");
            row.className = "ifc-info-row";
            const k = document.createElement("span");
            k.className = "ifc-info-key";
            k.textContent = label;
            const v = document.createElement("span");
            v.className = "ifc-info-value";
            v.textContent = value;
            row.appendChild(k);
            row.appendChild(v);
            this.info.appendChild(row);
        }

        this.info.style.display = "block";
        if (this.selected.size > 1) {
            this.setStatus(this.selected.size + " elementos selecionados");
        }
    }

    // -----------------------------------------------------------------------
    // Câmera, render e UI
    // -----------------------------------------------------------------------

    private fitAll(): void {
        const box = new Box3();
        this.visibleModels().forEach((model: LoadedModel): void => {
            for (const batch of model.batches) {
                if (batch.geometry.boundingBox) {
                    box.union(batch.geometry.boundingBox);
                }
            }
        });
        if (box.isEmpty()) {
            return;
        }

        const sphere = box.getBoundingSphere(new Sphere());
        const radius = Math.max(sphere.radius, 0.5);
        const fov = (this.camera.fov * Math.PI) / 180;
        const distance = (radius / Math.sin(fov / 2)) * 1.05;
        const direction = new Vector3(1, 0.75, 1).normalize();

        this.camera.position.copy(sphere.center).addScaledVector(direction, distance);
        this.camera.near = Math.max(distance / 2000, 0.01);
        this.camera.far = distance + radius * 6;
        this.camera.updateProjectionMatrix();
        this.controls.target.copy(sphere.center);
        this.controls.update();

        // Grade sob o modelo, proporcional ao tamanho.
        const size = box.getSize(new Vector3());
        const span = Math.max(10, Math.ceil((Math.max(size.x, size.z) * 1.5) / 10) * 10);
        this.scene.remove(this.grid);
        this.grid.geometry.dispose();
        this.grid = new GridHelper(span, 20, 0x8a8a8a, 0xd0d0d0);
        this.grid.position.set(sphere.center.x, box.min.y - 0.01, sphere.center.z);
        this.grid.visible = this.settings.showGrid;
        this.scene.add(this.grid);

        this.requestRender();
    }

    private resize(width: number, height: number): void {
        const w = Math.max(1, Math.floor(width));
        const h = Math.max(1, Math.floor(height));
        this.renderer.setSize(w, h, false);
        this.camera.aspect = w / h;
        this.camera.updateProjectionMatrix();
        this.requestRender();
    }

    /** Render sob demanda: sem laço contínuo quando a cena está parada. */
    private requestRender = (): void => {
        if (this.renderRequested || this.disposed) {
            return;
        }
        this.renderRequested = true;
        this.frameId = requestAnimationFrame(this.renderFrame);
    };

    private renderFrame = (): void => {
        this.renderRequested = false;
        if (this.disposed) {
            return;
        }
        const moving = this.controls.update();
        this.renderer.render(this.scene, this.camera);
        if (moving) {
            this.requestRender();
        }
    };

    private setStatus(message: string): void {
        this.status.textContent = message;
    }

    private showLanding(title: string, message: string): void {
        while (this.landing.firstChild) {
            this.landing.removeChild(this.landing.firstChild);
        }
        const box = document.createElement("div");
        const strong = document.createElement("strong");
        strong.textContent = title;
        const text = document.createElement("p");
        text.textContent = message;
        box.appendChild(strong);
        box.appendChild(text);
        this.landing.appendChild(box);
        this.landing.style.display = "flex";
    }

    private hideLanding(): void {
        this.landing.style.display = "none";
    }

    private errorText(error: unknown): string {
        if (error instanceof Error) {
            return error.message;
        }
        return String(error);
    }

    private showError(message: string, error: unknown): void {
        console.error(message, error);
        const detail = message + " " + this.errorText(error);
        if (this.models.size === 0) {
            this.showLanding("Erro ao carregar IFC", detail);
        }
        this.setStatus(detail);
    }
}
