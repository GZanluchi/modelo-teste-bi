// =============================================================================
// Consulta: ArquivosIFC   (desmarque "Habilitar carga" — é só base das outras)
// Vai direto à pasta (sem listar o site inteiro) e traz .ifc e .ifcgeo.
// Autenticação: Conta organizacional.
// =============================================================================
let
    // ====================== PREENCHA SE MUDAR A PASTA ======================
    UrlSite        = "https://grupoayoshii.sharepoint.com/sites/SPO-AYOSHII-PLANEJAMENTO",
    TrechoBiblio1  = "PLANEJAMENTO",            // partes do nome da biblioteca
    TrechoBiblio2  = "GERAL",
    Subpasta1      = "POWER BI",
    Subpasta2      = "DASHBOARD - Projetos",
    // =======================================================================

    Site = SharePoint.Contents(UrlSite, [ApiVersion = 15]),
    Biblioteca = Table.SelectRows(Site, each
        Text.Contains(Text.Upper([Name]), TrechoBiblio1) and Text.Contains(Text.Upper([Name]), TrechoBiblio2)){0}[Content],
    Nivel1 = Biblioteca{[Name = Subpasta1]}[Content],
    Pasta  = Nivel1{[Name = Subpasta2]}[Content],

    ComExtensao = Table.AddColumn(Pasta, "Extensao", each Text.Lower([Extension]), type text),
    SoModelos   = Table.SelectRows(ComExtensao, each [Extensao] = ".ifc" or [Extensao] = ".ifcgeo"),
    ComModelo   = Table.AddColumn(SoModelos, "Modelo", each
                    Text.BeforeDelimiter([Name], ".", {0, RelativePosition.FromEnd}), type text),
    Colunas     = Table.SelectColumns(ComModelo, {"Modelo", "Extensao", "Name", "Date modified", "Content"}),
    ComPasta    = Table.AddColumn(Colunas, "Folder Path", each "/" & Subpasta1 & "/" & Subpasta2 & "/", type text)
in
    ComPasta
