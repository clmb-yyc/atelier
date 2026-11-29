package com.clmb.atelier;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;
import org.springframework.security.oauth2.jose.jws.MacAlgorithm;
import org.springframework.security.oauth2.jwt.JwsHeader;
import org.springframework.security.oauth2.jwt.JwtClaimsSet;
import org.springframework.security.oauth2.jwt.JwtEncoderParameters;
import org.springframework.security.oauth2.jwt.NimbusJwtEncoder;
import org.springframework.test.context.ActiveProfiles;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

import javax.crypto.spec.SecretKeySpec;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.time.Instant;
import java.util.Base64;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;

@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT, properties = {
        "ATELIER_METRICS_LOGGING_ENABLED=true",
        "server.address=127.0.0.1",
        "spring.datasource.url=jdbc:h2:mem:ateliermetrics;MODE=PostgreSQL;DB_CLOSE_DELAY=-1",
        "spring.jpa.hibernate.ddl-auto=create-drop"
})
@ActiveProfiles("test")
@ExtendWith(OutputCaptureExtension.class)
class AtelierMetricsLoggingTests {
    private static final String METRICS_PAYLOAD = "{\"event\":\"atelier_metrics\"";

    @Autowired JsonMapper json;
    @Value("${local.server.port}") int port;
    @Value("${atelier.jwt.secret}") String signingSecret;

    @Test
    void logsPoolHttpAndSqlMetricsWithoutAnActuatorListener(CapturedOutput output) throws Exception {
        String bearer = "Bearer " + token();
        try (var client = HttpClient.newHttpClient()) {
            var create = request("/api/organizations").header("Authorization", bearer)
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString("{\"name\":\"Metric Test Org\"}")).build();
            var organization = client.send(create, HttpResponse.BodyHandlers.ofString());
            assertThat(organization.statusCode()).isEqualTo(201);
            String organizationId = json.readTree(organization.body()).path("id").asString();

            var passes = request("/api/organizations/" + organizationId + "/passes")
                    .header("Authorization", bearer).build();
            assertThat(client.send(passes, HttpResponse.BodyHandlers.discarding()).statusCode()).isEqualTo(200);
            assertThat(client.send(request("/health").build(), HttpResponse.BodyHandlers.discarding())
                    .statusCode()).isEqualTo(200);
            assertThat(client.send(request("/actuator/metrics").header("Authorization", bearer).build(),
                    HttpResponse.BodyHandlers.discarding()).statusCode()).isEqualTo(404);
        }

        await().atMost(Duration.ofSeconds(15)).untilAsserted(() -> {
            var snapshots = output.getOut().lines().filter(line -> line.contains(METRICS_PAYLOAD))
                    .map(line -> json.readTree(line.substring(line.indexOf(METRICS_PAYLOAD)))).toList();
            assertThat(snapshots).anySatisfy(this::assertPassListMetrics);
            JsonNode latest = snapshots.getLast();
            assertThat(latest.path("sql")).anySatisfy(operation -> {
                assertThat(operation.path("endpoint").asString()).isEqualTo("/api/organizations/{organizationId}/passes");
                assertThat(operation.path("statements").path("count").asLong()).isZero();
            });
        });
    }

    private void assertPassListMetrics(JsonNode snapshot) {
        JsonNode hikari = snapshot.path("hikari").path(0);
        assertThat(hikari.path("max").asDouble()).isPositive();
        assertThat(hikari.path("active").isNumber()).isTrue();
        assertThat(hikari.path("idle").isNumber()).isTrue();
        assertThat(hikari.path("pending").isNumber()).isTrue();
        assertThat(hikari.path("acquire").path("count").asLong()).isPositive();
        assertThat(hikari.path("usage").path("count").asLong()).isPositive();

        JsonNode tomcat = snapshot.path("tomcat").path(0);
        assertThat(tomcat.path("max").asDouble()).isPositive();
        assertThat(tomcat.path("busy").isNumber()).isTrue();
        assertThat(tomcat.path("current").isNumber()).isTrue();
        assertThat(snapshot.path("gcPause").path("count").isNumber()).isTrue();

        String route = "/api/organizations/{organizationId}/passes";
        assertThat(snapshot.path("http")).anySatisfy(endpoint -> {
            assertThat(endpoint.path("endpoint").asString()).isEqualTo(route);
            assertThat(endpoint.path("latency").path("meanMs").asDouble()).isPositive();
        });
        assertThat(snapshot.path("sql")).anySatisfy(operation -> {
            assertThat(operation.path("method").asString()).isEqualTo("GET");
            assertThat(operation.path("endpoint").asString()).isEqualTo(route);
            assertThat(operation.path("statements").path("count").asLong()).isEqualTo(3);
            assertThat(operation.path("statements").path("meanMs").asDouble()).isPositive();
            assertThat(operation.path("batches").path("count").asLong()).isZero();
        });
    }

    private HttpRequest.Builder request(String path) {
        return HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + path))
                .timeout(Duration.ofSeconds(5));
    }

    private String token() {
        var key = new SecretKeySpec(Base64.getDecoder().decode(signingSecret), "HmacSHA256");
        var encoder = NimbusJwtEncoder.withSecretKey(key).algorithm(MacAlgorithm.HS256).build();
        Instant now = Instant.now();
        var claims = JwtClaimsSet.builder().issuer("clmb-auth").subject(UUID.randomUUID().toString())
                .issuedAt(now).expiresAt(now.plusSeconds(60)).build();
        return encoder.encode(JwtEncoderParameters.from(JwsHeader.with(MacAlgorithm.HS256).build(), claims))
                .getTokenValue();
    }
}
