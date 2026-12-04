# IFC Viewer 3D para Power BI

Visual customizado para abrir modelos IFC dentro de relatórios Power BI, permitindo navegação 3D, seleção de elementos BIM e integração com filtros e seleções do Power BI.

## Funcionalidades

- Abertura de modelos IFC por URL HTTPS.
- Upload local de arquivos `.ifc`.
- Navegação 3D com orbit, zoom e pan.
- Enquadramento automático do modelo.
- Grade de referência opcional.
- Identificação de elementos por `GlobalId` e `Express ID`.
- Seleção cruzada entre elementos do modelo e outros visuais do Power BI.
- Exibição de tooltip associada aos elementos.
- Configurações de aparência diretamente no painel de formatação.

## Requisitos

- Node.js 20 LTS
- Power BI Desktop
- Modo de desenvolvedor de visuais habilitado
- Acesso à internet para carregamento do WASM (quando utilizado o valor padrão)

## Desenvolvimento

Instalar dependências:

```bash
npm install
```

Executar em modo de desenvolvimento:

```bash
npm run start
```

## Geração do pacote

Para gerar o arquivo PBIVIZ:

```bash
npm run package
```

O pacote compilado será disponibilizado em:

```text
dist/*.pbiviz
```

## Campos do Visual

### URL do arquivo IFC

URL HTTPS do arquivo IFC.

O endpoint deve:

- Permitir acesso ao arquivo
- Suportar CORS
- Retornar diretamente o conteúdo IFC

### ID do elemento IFC

Campo utilizado para associação entre os elementos do modelo e os dados do Power BI.

Pode ser:

- GlobalId (recomendado)
- Express ID

### Valor para cor

Campo reservado para futuras implementações de coloração condicional.

### Tooltip

Texto exibido quando o elemento é selecionado.

## Configurações Disponíveis

### Modelo IFC

- URL padrão do IFC
- Caminho do arquivo WASM
- Permitir upload local

### Aparência

- Cor de fundo
- Mostrar grade
- Mostrar barra de ferramentas

## Uso Recomendado

### Desenvolvimento

Utilizar:

```text
https://unpkg.com/web-ifc@0.0.57/
```

como caminho padrão do WASM.

### Produção

Recomenda-se:

- Hospedar o arquivo IFC em um ambiente corporativo HTTPS
- Hospedar o WASM internamente
- Utilizar o mesmo domínio para IFC e WASM sempre que possível
- Garantir políticas CORS adequadas

## Limitações Conhecidas

- A coloração condicional ainda não está implementada.
- Modelos IFC muito grandes podem consumir memória significativa.
- URLs sem suporte a CORS não poderão ser carregadas.
- Algumas políticas corporativas podem bloquear downloads externos.
- A publicação no AppSource exige validações adicionais de segurança e privacidade.

## Modelo de Dados Sugerido

| IfcUrl | GlobalId | Status | IndicadorNumerico | Descricao |
|---------|---------|---------|---------|---------|

Mapeamento recomendado:

| Campo Power BI | Campo do Visual |
|---------------|---------------|
| IfcUrl | URL do arquivo IFC |
| GlobalId | ID do elemento IFC |
| IndicadorNumerico | Valor para cor |
| Descricao | Tooltip |

## Estrutura do Projeto

```text
.github/workflows/build-pbiviz.yml
capabilities.json
package.json
pbiviz.json
tsconfig.json

visual.ts
visual.less

icon.png
README.md
```

## Tecnologias Utilizadas

- Power BI Custom Visuals API 5.11.1
- Three.js 0.149.0
- web-ifc 0.0.57
- web-ifc-three 0.0.126
- TypeScript 5.x
- GitHub Actions
