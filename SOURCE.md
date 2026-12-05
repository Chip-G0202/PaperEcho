# PaperEcho corresponding source

PaperEcho v3.0 and later project code uses [GNU AGPL v3 or any later version published by the Free Software Foundation](LICENSE) (`AGPL-3.0-or-later`). The [historical MIT notice](LICENSES/PaperEcho-historical-MIT.txt) remains available.

Use the full Git commit recorded in the artifact's build identity or release manifest to obtain the matching source from the [PaperEcho repository](https://github.com/Chip-G0202/PaperEcho). The desktop version and the DSH plugin build metadata identify the source revision. Software Update shows the license and links to the exact published revision for eligible clean builds. An unpacked source checkout already contains this source.

Official release assets must accompany a public, version-matched Corresponding Source snapshot, including build and installation scripts, dependency manifests and lockfiles, and source required by bundled third-party terms. Preserve the source offer with the binary for as long as the license requires. Use the release commit and immutable archive checksums to verify the match. The matching source snapshot contains the release procedure in `docs/release-checklist.md`. An unpublished development commit may only be available in its originating checkout.

When a modified version is made available for remote interaction, its users must be offered that deployed version's Corresponding Source as required by AGPL section 13. Downstream distributors can specify their own immutable HTTPS source publication in the root package.json `correspondingSource` field before building. User workspaces, literature records, and credentials remain private. The local listener and access permissions remain governed by the application's runtime configuration.
