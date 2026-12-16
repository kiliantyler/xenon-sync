# Builds the single-container image (docs/installation.md, "Quick start"):
#
#   docker buildx bake
#
# It reuses the stages the Compose images build: the server image from
# server/Dockerfile and the dashboard's build stage from web/Dockerfile.

group "default" {
  targets = ["standalone"]
}

target "standalone" {
  context    = "standalone"
  dockerfile = "Dockerfile"
  contexts = {
    server        = "target:server"
    web-builder   = "target:web-builder"
  }
  tags = ["xenon-sync:local"]
}

target "server" {
  context = "server"
}

target "web-builder" {
  context    = "."
  dockerfile = "web/Dockerfile"
  target     = "builder"
}
