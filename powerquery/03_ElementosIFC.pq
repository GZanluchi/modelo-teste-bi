// =============================================================================
// Consulta: ElementosIFC   (opcional — habilita destaque e filtro cruzado)
// Extrai GlobalId, entidade e nome direto do texto STEP de cada IFC.
// Leitor simples: assume uma entidade por linha (padrão de Revit, Archicad,
// Tekla). Entidades quebradas em várias linhas são ignoradas.
// =============================================================================
let
    Prefixos = {"IFCREL", "IFCPROPERTY", "IFCELEMENTQUANTITY", "IFCOWNERHISTORY",
                "IFCOPENINGELEMENT", "IFCPROJECT", "IFCPRESENTATION", "IFCQUANTITY"},

    Base = Table.SelectColumns(Table.SelectRows(ArquivosIFC, each [Extensao] = ".ifc"), {"Modelo", "Content"}),

    ComLinhas = Table.AddColumn(Base, "Linhas", each
        let
            Todas = Lines.FromBinary([Content], null, null, 65001),
            Entidades = List.Select(Todas, each Text.StartsWith(_, "#") and Text.Contains(_, "('"))
        in
            Entidades
    ),
    Expandido = Table.ExpandListColumn(Table.RemoveColumns(ComLinhas, {"Content"}), "Linhas"),

    ComEntidade = Table.AddColumn(Expandido, "Entidade", each
        Text.Upper(Text.Trim(Text.BetweenDelimiters([Linhas], "=", "("))), type text),

    Filtrado = Table.SelectRows(ComEntidade, (r) =>
        not List.AnyTrue(List.Transform(Prefixos, (p) => Text.StartsWith(r[Entidade], p)))
        and not Text.EndsWith(r[Entidade], "TYPE")
        and not Text.EndsWith(r[Entidade], "STYLE")
    ),

    ComGlobalId = Table.AddColumn(Filtrado, "GlobalId", each
        Text.BetweenDelimiters([Linhas], "('", "'"), type text),

    ComNome = Table.AddColumn(ComGlobalId, "Nome", each
        let
            Resto  = Text.AfterDelimiter([Linhas], "',"),          // #41,'Nome',...
            Campo3 = Text.AfterDelimiter(Resto, ","),               // 'Nome',...
            Nome   = if Text.StartsWith(Campo3, "'") then Text.BetweenDelimiters(Campo3, "'", "'") else null
        in
            Nome, type text),

    Valido = Table.SelectRows(ComNome, each Text.Length([GlobalId]) = 22),
    Final  = Table.RemoveColumns(Valido, {"Linhas"}),
    SemDuplicados = Table.Distinct(Final, {"Modelo", "GlobalId"})
in
    SemDuplicados
