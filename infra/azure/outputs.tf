output "public_ip" {
  value = azurerm_public_ip.lab.ip_address
}

output "hostname" {
  description = "Azure-provided DNS name. This is the demo URL."
  value       = azurerm_public_ip.lab.fqdn
}

output "storefront_url" {
  value = "http://${azurerm_public_ip.lab.fqdn}"
}

output "ssh" {
  value = "ssh ${var.admin_username}@${azurerm_public_ip.lab.fqdn}"
}

output "jaeger_tunnel" {
  description = "Jaeger is bound to loopback on the VM. Run this, then open http://localhost:16686"
  value       = "ssh -L 16686:localhost:16686 ${var.admin_username}@${azurerm_public_ip.lab.fqdn}"
}

output "mcp_endpoint" {
  description = "Register this in PlayerZero as a private MCP server (Streamable HTTP)."
  value       = "http://${azurerm_public_ip.lab.fqdn}:8000/mcp"
}

output "grafana_tunnel" {
  description = "Grafana is loopback-only. Run this, then open http://localhost:3000 (admin)."
  value       = "ssh -L 3000:localhost:3000 ${var.admin_username}@${azurerm_public_ip.lab.fqdn}"
}
