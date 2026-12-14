// =============================================================================
// Consulta: ArquivosIFC   (desmarque "Habilitar carga" — é só base das outras)
// Lista os .ifc de uma pasta do SharePoint. Autenticação: Conta organizacional.
// =============================================================================
let
    // ===== PARÂMETROS — ajuste aqui =====
    UrlSite     = "https://grupoayoshii.sharepoint.com/sites/NOME_DO_SITE",
    TrechoPasta = "/Modelos IFC/",   // parte do caminho da pasta onde estão os IFC

    Arquivos = SharePoint.Files(UrlSite, [ApiVersion = 15]),
    SoIfc = Table.SelectRows(
        Arquivos,
        each Text.Lower([Extension]) = ".ifc"
            and Text.Contains([Folder Path], TrechoPasta, Comparer.OrdinalIgnoreCase)
    ),
    Resultado = Table.SelectColumns(SoIfc, {"Name", "Folder Path", "Date modified", "Content"}),
    Renomeado = Table.RenameColumns(Resultado, {{"Name", "Modelo"}})
in
    Renomeado
