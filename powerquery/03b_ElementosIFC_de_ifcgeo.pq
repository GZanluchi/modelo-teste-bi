// =============================================================================
// Consulta: ElementosIFC  — versão que lê do .ifcgeo (não precisa do IFC na pasta)
// Usa os metadados embutidos pelo conversor (GlobalId, nome, tipo IFC, pavimento).
// Use esta OU a 03_ElementosIFC.pq (que lê o texto do IFC), não as duas.
// Pavimento/Cota vêm vazios em .ifcgeo gerados antes do conversor v1.3.
// =============================================================================
let
    Base = Table.SelectRows(ArquivosIFC, each [Extensao] = ".ifcgeo"),

    ComMeta = Table.AddColumn(Base, "Meta", each
        let
            Bin     = Binary.Buffer(Binary.Decompress([Content], Compression.GZip)),
            TamJson = BinaryFormat.ByteOrder(BinaryFormat.UnsignedInteger32, ByteOrder.LittleEndian)(Binary.Range(Bin, 8, 4)),
            Json    = Json.Document(Binary.Range(Bin, 12, TamJson), 65001)
        in
            Json[meta]),

    ComTabela = Table.AddColumn(ComMeta, "Elementos", each
        let
            m        = [Meta],
            Qtde     = List.Count(m[expressId]),
            Storeys  = if Record.HasFields(m, "storeys") then m[storeys] else {},
            Indices  = if Record.HasFields(m, "storeyIndex") then m[storeyIndex] else List.Repeat({-1}, Qtde),
            Pav      = List.Transform(Indices, (i) => if i >= 0 then Storeys{i}[name] else null),
            Cota     = List.Transform(Indices, (i) => if i >= 0 then Storeys{i}[elevation] else null),
            Ordem    = List.Transform(Indices, (i) => if i >= 0 then i + 1 else null)
        in
            Table.FromColumns(
                {m[globalId], m[name], List.Transform(m[typeIndex], (i) => m[types]{i}), m[expressId], Pav, Cota, Ordem},
                {"GlobalId", "Nome", "Entidade", "ExpressId", "Pavimento", "CotaPavimento", "OrdemPavimento"})),

    Expandido = Table.ExpandTableColumn(
        Table.SelectColumns(ComTabela, {"Modelo", "Elementos"}),
        "Elementos", {"GlobalId", "Nome", "Entidade", "ExpressId", "Pavimento", "CotaPavimento", "OrdemPavimento"}),
    Tipado = Table.TransformColumnTypes(Expandido,
        {{"GlobalId", type text}, {"Nome", type text}, {"Entidade", type text}, {"ExpressId", Int64.Type},
         {"Pavimento", type text}, {"CotaPavimento", type number}, {"OrdemPavimento", Int64.Type}}),
    SemVazio = Table.SelectRows(Tipado, each [GlobalId] <> null and [GlobalId] <> ""),
    SemDuplicados = Table.Distinct(SemVazio, {"Modelo", "GlobalId"})
in
    SemDuplicados
