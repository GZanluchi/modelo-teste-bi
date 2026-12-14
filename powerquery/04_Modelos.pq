// =============================================================================
// Consulta: Modelos   (dimensão para a segmentação "qual modelo abrir")
// Relacionamentos (1:* , direção única):
//   Modelos[Modelo] -> ModelosIFC[Modelo]
//   Modelos[Modelo] -> ElementosIFC[Modelo]
// NÃO relacione ModelosIFC com ElementosIFC diretamente.
// =============================================================================
let
    Base = Table.SelectColumns(ArquivosIFC, {"Modelo", "Folder Path", "Date modified"}),
    Tipado = Table.TransformColumnTypes(Base, {{"Modelo", type text}, {"Date modified", type datetime}})
in
    Tipado
