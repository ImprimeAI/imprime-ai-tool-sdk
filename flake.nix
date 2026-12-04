{
  description = "Ambiente de desenvolvimento do imprime-ai-tool-sdk";

  inputs = {
    # Usando o canal unstable para ter as versões mais recentes do Node.js
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
  };

  outputs = { self, nixpkgs }:
    let
      # Sistemas que seu devshell vai suportar (Linux, Mac)
      supportedSystems = [ "x86_64-linux" "aarch64-linux" "x86_64-darwin" "aarch64-darwin" ];

      # Função para gerar as configurações para cada sistema automaticamente
      forAllSystems = nixpkgs.lib.genAttrs supportedSystems;

      nixpkgsFor = forAllSystems (system: import nixpkgs { inherit system; });
    in
    {
      devShells = forAllSystems (system:
        let
          pkgs = nixpkgsFor.${system};
        in
        {
          default = pkgs.mkShell {
            # Aqui você define os pacotes que ficarão disponíveis no terminal
            buildInputs = with pkgs; [
              nodejs_22
              pnpm
            ];

            # Comandos executados automaticamente ao entrar no shell
            shellHook = ''
              echo "🟢 Ambiente imprime-ai-tool-sdk ativado!"
              echo "📦 Node versão: $(node -v)"
              echo "📦 PNPM versão: $(pnpm -v)"
            '';
          };
        });
    };
}