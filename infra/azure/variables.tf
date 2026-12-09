variable "name" {
  description = "Name prefix for every resource. Change it to run a second lab alongside this one."
  type        = string
  default     = "pz-demo-lab"
}

variable "location" {
  description = "Azure region. eastus is where the vCPU quota was verified."
  type        = string
  default     = "eastus"
}

variable "vm_size" {
  description = <<-EOT
    x86_64, 4 vCPU / 16 GB, dedicated cores.

    Chosen over the ARM (Cobalt) D4ps_v6 deliberately, even though ARM is ~27% cheaper.
    The credits expire unused, so a discount saves nothing — it just forfeits more back
    to Microsoft. In exchange for that non-saving, x86 removes two frictions: anything we
    build ourselves later needs no buildx --platform step (a default CI runner emits x86
    only, and an ARM host then fails with `exec format error`), and x86 capacity is more
    reliably available.

    Do NOT substitute B4ms. Its base CPU performance is 22.5%, so it sustains ~0.9 vCPU
    once burst credits drain, and eleven containers with four JVMs is not a bursty
    workload. It would present as "the demo is mysteriously slow" during a call.

    Changing this has TWO independent gates, and both bit us on the way here:

    1. Per-family quota. The subscription allows 10 vCPUs regionally, but per-family
       limits differ and many are 0. D4as_v5 failed this way — DASv5 family limit is 0.
         az vm list-usage --location eastus -o table | grep -i 'Family'

    2. Regional capacity. A size can exist and have quota and still not be offered here.
       D4s_v6 failed this way, with SkuNotAvailable / Capacity Restrictions. `az vm
       list-sizes` does NOT tell you this; it only says the SKU exists. Use:
         az vm list-skus --location eastus --resource-type virtualMachines --size Standard_D4

    D4as_v7 clears both. Fallbacks that also clear both: D4s_v7, D4ds_v7.
  EOT
  type        = string
  default     = "Standard_D4as_v7"
}

variable "os_disk_size_gb" {
  description = "64 GB is free under the 12-month P6 allowance and fits the image set with room."
  type        = number
  default     = 64
}

variable "admin_username" {
  type    = string
  default = "azureuser"
}

variable "ssh_public_key_path" {
  description = <<-EOT
    Public key placed on the VM. Password login is disabled, so this is the only way in —
    if the file does not exist, `terraform apply` fails before creating anything.
  EOT
  type        = string
  default     = "~/.ssh/id_ed25519.pub"
}

variable "ssh_source_cidr" {
  description = <<-EOT
    Who may reach port 22. Set this to your own address — find it with `curl -s ifconfig.me`
    and write it as "1.2.3.4/32". Leaving it as "*" exposes SSH to the internet; key-only
    auth still applies, but there is no reason to accept the noise.
  EOT
  type        = string
  default     = "*"
}

variable "tags" {
  type = map(string)
  default = {
    project    = "pz-demo-lab"
    managed_by = "terraform"
  }
}

variable "mcp_source_cidr" {
  description = <<-EOT
    Who may reach the Grafana MCP port (8000). PlayerZero connects from its own cloud and
    requires SSE or Streamable HTTP — a local stdio server is explicitly not supported —
    so this cannot be tunnelled and has to be publicly reachable.

    Left open deliberately for the proof of concept. The real protection is the bearer
    token mcp-grafana enforces: unauthenticated requests are rejected with 401. Narrow
    this to PlayerZero's egress addresses once support confirms them.
  EOT
  type        = string
  default     = "*"
}
