// =============================================================================
// Consulta: ModelosIFC   (vai para o visual: Modelo | Indice | Dados)
// Para cada modelo usa o .ifcgeo (otimizado) se ele for igual ou mais novo
// que o .ifc; senão usa o .ifc (lento, até alguém converter de novo).
// Coluna "Fonte" mostra qual foi usado — útil numa tabela de conferência.
// =============================================================================
let
    TamanhoBloco = 30000,

    Agrupado = Table.Group(
        ArquivosIFC,
        {"Modelo"},
        {{"Arquivo", (t) =>
            let
                Geo = Table.SelectRows(t, each [Extensao] = ".ifcgeo"),
                Ifc = Table.SelectRows(t, each [Extensao] = ".ifc"),
                UsaGeo = not Table.IsEmpty(Geo)
                    and (Table.IsEmpty(Ifc) or List.Max(Geo[Date modified]) >= List.Max(Ifc[Date modified]))
            in
                if UsaGeo then Table.Max(Geo, "Date modified") else Table.Max(Ifc, "Date modified"),
          type record}}
    ),
    Expandido = Table.ExpandRecordColumn(Agrupado, "Arquivo", {"Extensao", "Date modified", "Content"}),
    ComFonte  = Table.AddColumn(Expandido, "Fonte", each
                    if [Extensao] = ".ifcgeo" then "Otimizado" else "IFC (converter)", type text),

    // .ifcgeo já vem compactado pelo conversor; o .ifc é compactado aqui.
    ComTexto = Table.AddColumn(ComFonte, "Base64", each
        if [Extensao] = ".ifcgeo"
        then Binary.ToText([Content], BinaryEncoding.Base64)
        else Binary.ToText(Binary.Compress([Content], Compression.GZip), BinaryEncoding.Base64),
        type text),
    SemBinario = Table.RemoveColumns(ComTexto, {"Content", "Extensao"}),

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
    Expandido2 = Table.ExpandTableColumn(SemBase64, "Blocos", {"Indice", "Dados"}),
    Tipado = Table.TransformColumnTypes(
        Expandido2,
        {{"Modelo", type text}, {"Indice", Int64.Type}, {"Dados", type text},
         {"Date modified", type datetime}, {"Fonte", type text}}
    )
in
    Tipado
