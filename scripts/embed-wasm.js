/*
 * Gera src/webIfcWasm.ts com o web-ifc.wasm em base64.
 *
 * Por quê: o visual roda em sandbox dentro do Power BI. Embutir o WASM
 * garante que JS e WASM sejam sempre da mesma versão e elimina a
 * dependência de CDN externo (unpkg), frequentemente bloqueado em redes
 * corporativas.
 *
 * Executado automaticamente por "npm run package" e "npm run start".
 */
const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const pkgDir = path.join(root, "node_modules", "web-ifc");
const wasmFile = path.join(pkgDir, "web-ifc.wasm");
const outFile = path.join(root, "src", "webIfcWasm.ts");

if (!fs.existsSync(wasmFile)) {
    console.error("ERRO: " + wasmFile + " não encontrado. Rode 'npm install' antes.");
    process.exit(1);
}

const version = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8")).version;
const base64 = fs.readFileSync(wasmFile).toString("base64");

const content =
    "/* eslint-disable */\n" +
    "// Gerado por scripts/embed-wasm.js. Não editar nem versionar.\n" +
    "export const WEB_IFC_VERSION = " + JSON.stringify(version) + ";\n" +
    "export const WEB_IFC_WASM_BASE64 = " + JSON.stringify(base64) + ";\n";

fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, content);

console.log(
    "web-ifc " + version + ": WASM embutido em src/webIfcWasm.ts (" +
    (base64.length / 1024 / 1024).toFixed(2) + " MB em base64)."
);
