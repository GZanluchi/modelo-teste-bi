// =============================================================================
// Consulta: ModelosIFC   (vai para o visual: Modelo | Indice | Dados)
// Comprime cada IFC (GZip), converte para base64 e fatia em blocos de texto.
// Blocos de 30.000 caracteres: múltiplo de 4 e abaixo do limite de 32.766
// caracteres por valor de texto.
// =============================================================================
let
    TamanhoBloco = 30000,

    Base = ArquivosIFC,
    ComTexto = Table.AddColumn(
        Base,
        "Base64",
        each Binary.ToText(Binary.Compress([Content], Compression.GZip), BinaryEncoding.Base64),
        type text
    ),
    SemBinario = Table.RemoveColumns(ComTexto, {"Content", "Folder Path"}),

    ComBlocos = Table.AddColumn(
        SemBinario,
        "Blocos",
        (linha) =>
            let
                Texto = linha[Base64],
                Quantidade = Number.RoundUp(Text.Length(Texto) / TamanhoBloco)
            in
                Table.FromRecords(
                    List.Transform(
                        {0 .. Quantidade - 1},
                        (i) => [Indice = i, Dados = Text.Middle(Texto, i * TamanhoBloco, TamanhoBloco)]
                    )
                )
    ),
    SemBase64 = Table.RemoveColumns(ComBlocos, {"Base64"}),
    Expandido = Table.ExpandTableColumn(SemBase64, "Blocos", {"Indice", "Dados"}),
    Tipado = Table.TransformColumnTypes(
        Expandido,
        {{"Modelo", type text}, {"Indice", Int64.Type}, {"Dados", type text}, {"Date modified", type datetime}}
    )
in
    Tipado
