package com.clmb.atelier.passes;

import com.clmb.atelier.organizations.OrganizationRepository;
import jakarta.persistence.EntityManager;
import jakarta.persistence.EntityManagerFactory;
import org.hibernate.dialect.PostgreSQLDialect;
import org.hibernate.engine.spi.SessionFactoryImplementor;
import org.springframework.stereotype.Component;

import java.util.UUID;

@Component
class PassIssuanceLock {
    private final EntityManager entityManager;
    private final OrganizationRepository organizations;
    private final boolean supportsAdvisoryLock;

    PassIssuanceLock(EntityManager entityManager, EntityManagerFactory factory, OrganizationRepository organizations) {
        this.entityManager = entityManager;
        this.organizations = organizations;
        supportsAdvisoryLock = factory.unwrap(SessionFactoryImplementor.class).getJdbcServices().getDialect()
                instanceof PostgreSQLDialect;
    }

    void acquire(UUID organizationId, UUID memberId) {
        if (!supportsAdvisoryLock) {
            // Preserve transactional serialization in the H2 test runtime.
            organizations.findForUpdate(organizationId).orElseThrow();
            return;
        }
        // The shared org lock coordinates with older tasks that still take an exclusive lock.
        // The lateral call runs for the locked row and serializes issuance only for this member.
        entityManager.createNativeQuery("""
                select 1
                from (select id from organizations where id = :organizationId for share) locked_org
                cross join lateral pg_advisory_xact_lock(
                    hashtextextended(concat('atelier.pass-issuance:', locked_org.id, ':', :memberKey), 0)
                )
                """, Integer.class)
                .setParameter("organizationId", organizationId)
                .setParameter("memberKey", String.valueOf(memberId))
                .getSingleResult();
    }
}
