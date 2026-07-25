{
  inputs = {
    nixpkgs.url = "github:nixos/nixpkgs/nixos-unstable";
    utils.url = "github:numtide/flake-utils";
  };

  outputs = {
    nixpkgs,
    utils,
    ...
  }: let
    out = system: let
      pkgs = import nixpkgs {
        inherit system;
      };

      commonPackages = with pkgs; [
        nodejs_22
        pnpm
      ];
    in {
      devShells = {
        default = pkgs.mkShell {
          buildInputs = commonPackages;
        };
      };
    };
  in
    with utils.lib; eachSystem defaultSystems out;
}
