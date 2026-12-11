# ADR 0006 — Native and OCI distribution
Status: Accepted goal; implementation pending M0.
Native Linux/systemd and Docker OCI are first-class distribution modes. Docker is not tenant runtime. Same state contract, no docker.sock or blanket privilege. Validate KVM and network requirements; document unsupported hosts. Backups restore durable data rather than live VM state.
