# IFC Viewer 3D para Power BI — v1.3

Visual customizado que abre modelos IFC guardados no **SharePoint** dentro de relatórios Power BI, sem upload manual, com destaque por filtros e filtro cruzado por `GlobalId`.

## Por que a v1.0 não funcionava com link do SharePoint

| Problema | Efeito |
|---|---|
| O visual roda em sandbox (origem `null`) e o SharePoint exige login e não libera CORS para essa origem | O `fetch` do link devolve erro ou a página HTML de login, nunca o IFC |
| `web-ifc-three@0.0.126` depende de `web-ifc@0.0.39`, mas o WASM vinha do unpkg na 0.0.57 (e o package.json pedia 0.0.77) | JS e WASM de versões diferentes: falhas aleatórias ao abrir modelos |
| `web-ifc-three` está descontinuado | Sem correções |
| Sem `getFormattingModel` (obrigatório na API 5.x) | As opções nunca apareciam no painel de formatação |

A alternativa de pedir um token Entra ID dentro do visual não se aplica: a Authentication API só funciona para visuais publicados no AppSource e vem desabilitada por padrão no tenant.

## Nova arquitetura

```
SharePoint (pasta de modelos)
   │  Power Query: SharePoint.Files (Conta organizacional, atualização agendada no Serviço)
   ▼
ModelosIFC  [Modelo | Indice | Dados]   ← IFC comprimido (GZip) → base64 → blocos de 30.000 caracteres
   │
   ▼
Visual: junta os blocos → descomprime (DecompressionStream nativo) → web-ifc (WASM embutido) → three.js
```

* **Autenticação e atualização** ficam com o Power BI, que já sabe ler o SharePoint.
* **WASM embutido no .pbiviz**: sem CDN externo e sem divergência de versão.
* **Geometria mesclada em lotes**: poucas chamadas de desenho, mesmo com dezenas de milhares de elementos.
* **Vários modelos ao mesmo tempo** (federação), com origem comum para não perder alinhamento nem precisão em coordenadas georreferenciadas.
* Modos alternativos mantidos: **URL direta** (só para servidores com CORS, ex.: Azure Blob com SAS) e **Abrir IFC** local.

## Abertura rápida: formato .ifcgeo (v1.2)

Abrir um IFC exige ler todo o texto STEP e gerar os triângulos, o que leva de segundos a minutos num IFC de 20 a 100 MB. O `.ifcgeo` guarda a geometria já pronta:

* **Geometrias únicas + instâncias**: janelas, portas e peças repetidas são gravadas uma vez só.
* **Posições quantizadas em 16 bits por geometria**: erro de até metade de (tamanho da peça ÷ 65.535). Uma peça de 70 m fica com erro de cerca de 0,5 mm.
* **Translações em precisão dupla**: coordenadas georreferenciadas não tremem.
* **Metadados embutidos** (GlobalId, tipo IFC, nome): o destaque e o painel de informações não dependem do web-ifc.

Conversor v1.3:

* **Exclusão antes da tesselação** (`StreamAllMeshesWithTypes`): armaduras e mobiliário (opções na página), aberturas e elementos virtuais nem chegam a ser processados.
* **Fusão de vértices** iguais (posição + normal) e remoção de triângulos degenerados após a quantização.
* **Pavimento de cada peça**, por `IfcRelContainedInSpatialStructure` e `IfcRelAggregates` (peça → conjunto, peça → ambiente → pavimento). Fica em `meta.storeys` / `meta.storeyIndex`, aparece no painel de informações do visual e na consulta `03b_ElementosIFC_de_ifcgeo.pq` (colunas Pavimento, CotaPavimento e OrdemPavimento).
* **Conversões em segundo plano** (Web Worker), duas em paralelo quando a máquina tem memória e núcleos suficientes. Se o navegador não permitir, a conversão roda na própria página.
* Qualidade das curvas selecionável (8, 12 ou 16 segmentos).

Fluxo:

1. Abra `converter/conversor-ifcgeo.html` no Chrome ou no Edge (precisa de internet para baixar o motor IFC). Arraste os `.ifc` e baixe os `.ifcgeo`.
2. Salve cada `.ifcgeo` na mesma pasta do SharePoint, com o mesmo nome do IFC (`Obra X.ifc` → `Obra X.ifcgeo`).
3. Atualize o relatório. `ModelosIFC` usa o `.ifcgeo` quando ele é igual ou mais novo que o `.ifc`. A coluna `Fonte` mostra qual arquivo foi usado.

No visual:

* Ao trocar de obra, a anterior fica **em cache na memória**. Voltar para ela não remonta nada (limite total de cerca de 9 milhões de vértices; acima disso, sai a obra usada há mais tempo).
* A barra de status mostra o tempo de cada etapa (por exemplo, `Obra X: otimizado, descompactar 0,3 s + montar 0,8 s`, ou `cache`).
* O tempo que o Power BI leva para **entregar os blocos** ao visual não pode ser medido pelo visual e continua existindo a cada troca de obra.

## Passo a passo no Power BI Desktop

1. **Obter dados → Consulta nula**, uma para cada arquivo da pasta `powerquery/`, com o mesmo nome:
   * `ArquivosIFC` — ajuste `UrlSite` e `TrechoPasta`. Clique com o botão direito → desmarque *Habilitar carga*.
   * `ModelosIFC` — blocos do modelo (vai para o visual).
   * `ElementosIFC` — GlobalIds extraídos do IFC (opcional: destaque e filtro cruzado).
   * `Modelos` — dimensão para a segmentação "qual modelo abrir".
2. Autenticação: **Conta organizacional**.
3. Relacionamentos (1:*, direção única): `Modelos[Modelo] → ModelosIFC[Modelo]` e `Modelos[Modelo] → ElementosIFC[Modelo]`. **Não** relacione `ModelosIFC` com `ElementosIFC`.
4. Crie a medida de `dax/IFC_Destaque.dax`.
5. No visual:

| Campo do visual | Campo do modelo |
|---|---|
| Modelo (nome do arquivo) | `ModelosIFC[Modelo]` |
| Índice do bloco | `ModelosIFC[Indice]` (sem resumir) |
| Dados do bloco (base64) | `ModelosIFC[Dados]` |
| Medida de destaque (opcional) | `[IFC Destaque]` |

6. Painel de formatação → **Filtro cruzado**: Tabela `ElementosIFC`, Coluna `GlobalId`. A partir daí, clicar num elemento 3D filtra os outros visuais (Ctrl/Shift + clique = seleção múltipla).
7. Segmentação com `Modelos[Modelo]` escolhe quais modelos carregar. Segmentações em colunas de `ElementosIFC` destacam os elementos no 3D.

## Compilação (sem Node local)

Suba o repositório no GitHub (estrutura abaixo) e rode o workflow **Compilar IFC Viewer para Power BI**. O `.pbiviz` fica em *Artifacts*.

Com Node 20 local: `npm install` e `npm run package` (gera o WASM embutido e o pacote em `dist/`).

```text
.github/workflows/build-pbiviz.yml
assets/icon.png
converter/conversor-ifcgeo.html
converter/ifcgeo-writer.mjs
dax/IFC_Destaque.dax
powerquery/*.pq
scripts/embed-wasm.js
src/visual.ts
style/visual.less
capabilities.json  package.json  pbiviz.json  tsconfig.json  .gitignore
```

O workflow também aceita `visual.ts`, `visual.less`, `embed-wasm.js` e `icon.png` soltos na raiz.

## Limitações e pontos a verificar

* **Tamanho**: o IFC vai para o modelo semântico como texto. Um IFC de 50 MB costuma comprimir bem com GZip (texto STEP), mas a taxa real depende do arquivo. Teste com o maior modelo antes de publicar.
* **Volume de dados do visual**: o visual pede os blocos em segmentos de 30.000 linhas (`fetchMoreData`). O limite total de memória que o Power BI entrega a um visual não foi medido aqui. Verifique com o maior modelo.
* **Medida de destaque**: a lista de GlobalIds é um texto único. Com filtros que deixam muitos milhares de elementos, o texto fica grande. Use o destaque com filtros seletivos.
* `ElementosIFC` usa um leitor simples (uma entidade por linha). Para extração completa de propriedades, prefira exportar via IfcOpenShell.
* A seleção por clique percorre todos os triângulos (sem BVH). Em modelos muito grandes, o clique pode levar algumas centenas de ms.
* O conversor usa o mesmo motor (web-ifc 0.0.77, 12 segmentos por círculo) do visual. Os dois caminhos geram a mesma geometria, a menos da quantização.
* Na v1.2, `Modelo` passou a ser o nome **sem extensão** (`Obra X`), para juntar `.ifc` e `.ifcgeo`.
* `.ifczip` não é suportado; use `.ifc`.
