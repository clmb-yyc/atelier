package com.clmb.atelier.gyms;

import com.clmb.atelier.gyms.entities.Gym;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;

import java.util.Optional;
import java.util.UUID;

public interface GymRepository extends JpaRepository<Gym, UUID> {
    @Query("""
            select gym.organizationId as organizationId,
                   case when org.id is not null then true else false end as organizationActive,
                   case when exists (
                       select 1 from OrganizationAdmin admin
                       where admin.id.organizationId = gym.organizationId and admin.id.userId = :actorId
                   ) or exists (
                       select 1 from GymStaff staff
                       where staff.id.gymId = gym.id and staff.id.userId = :actorId
                   ) then true else false end as allowed
            from Gym gym
            left join Organization org on org.id = gym.organizationId and org.archivedAt is null
            where gym.id = :gymId and gym.archivedAt is null
            """)
    Optional<GymAccess> findStaffOrAdminAccess(@Param("gymId") UUID gymId, @Param("actorId") UUID actorId);

    interface GymAccess {
        UUID getOrganizationId();

        boolean getOrganizationActive();

        boolean getAllowed();
    }
}
