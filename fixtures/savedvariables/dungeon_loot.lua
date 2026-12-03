
GuildweaverDB = {
	["gameRelease"] = "forever-live",
	["schemaVersion"] = 4,
	["meta"] = {
		["dungeonLootSeen"] = {
			["seq"] = 1,
			["windows"] = {
				{
					["at"] = 1791243105,
					["scope"] = "run:run-7f3a",
					["items"] = {
						[5397] = 1,
					},
				}, -- [1]
			},
		},
	},
	["sync"] = {
		["outbound"] = {
			["telemetry"] = {
				["mob_loot:Player-5826-02A1B3C4:Creature-0-5826-36-412-639-0000F1A2B3"] = {
					["kind"] = "event",
					["revision"] = 2,
					["updatedAt"] = 1791243080,
					["fingerprint"] = "6c1f0e9a",
					["envelope"] = {
						["schemaVersion"] = 1,
						["eventType"] = "mob_loot",
						["capturedAt"] = 1791243080,
						["characterId"] = "Player-5826-02A1B3C4",
						["installationId"] = "inst-3b9d2f",
						["realm"] = "Zul'jin",
						["region"] = "EU",
						["locale"] = "deDE",
						["gameBuild"] = {
							["version"] = "1.60.1",
							["build"] = "71204",
							["interface"] = 16001,
						},
						["addon"] = {
							["name"] = "Guildweaver",
							["version"] = "0.31.0",
						},
						["payloadSchemaVersion"] = 1,
						["payload"] = {
							["schemaVersion"] = 1,
							["observationId"] = "Creature-0-5826-36-412-639-0000F1A2B3",
							["activity"] = "corpse_loot",
							["source"] = {
								["guid"] = "Creature-0-5826-36-412-639-0000F1A2B3",
								["npcId"] = 639,
								["name"] = "Edwin van Cleef – Anführer der Defias",
								["nameSource"] = "unit_name",
								["classification"] = "elite",
								["kind"] = "creature",
								["role"] = "boss",
								["roleBasis"] = "atlas_npc_id",
							},
							["outputs"] = {
								{
									["itemId"] = 5191,
									["name"] = "Kranichfeder-Gürtel",
									["qualityId"] = 3,
									["iconFileDataId"] = 132493,
									["quantity"] = 1,
									["itemLink"] = "|cff0070dd|Hitem:5191::::::::30:::::::::|h[Kranichfeder-Gürtel]|h|r",
								}, -- [1]
								{
									["itemId"] = 10399,
									["name"] = "Blackened Defias Armor «Schwärze»",
									["qualityId"] = 2,
									["iconFileDataId"] = 132719,
									["quantity"] = 1,
								}, -- [2]
							},
							["context"] = {
								["location"] = {
									["zone"] = "Die Todesminen",
									["subzone"] = "Ironclad Cove",
									["coordinateSystem"] = "ui_map_normalized",
									["positionKind"] = "player_at_loot",
									["mapId"] = 291,
									["x"] = 0.41235,
									["y"] = 0.80514,
								},
								["instance"] = {
									["name"] = "Die Todesminen",
									["type"] = "party",
									["difficultyId"] = 1,
									["difficultyName"] = "Normal",
									["instanceId"] = 36,
								},
								["lootMethod"] = "group",
								["dungeonRun"] = {
									["runId"] = "run-7f3a",
								},
							},
							["capture"] = {
								["attribution"] = "loot_source_pairs",
								["visibility"] = "visible_to_observer",
								["yieldBasis"] = "loot_window",
								["inspection"] = "complete",
								["slotCount"] = 2,
								["observedAt"] = 1791243092,
							},
						},
					},
				},
				["dungeon_loot:Player-5826-02A1B3C4:w:1791243105.1"] = {
					["kind"] = "event",
					["revision"] = 1,
					["updatedAt"] = 1791243105,
					["fingerprint"] = "a49be210",
					["envelope"] = {
						["schemaVersion"] = 1,
						["eventType"] = "dungeon_loot",
						["capturedAt"] = 1791243105,
						["characterId"] = "Player-5826-02A1B3C4",
						["installationId"] = "inst-3b9d2f",
						["realm"] = "Zul'jin",
						["region"] = "EU",
						["locale"] = "deDE",
						["gameBuild"] = {
							["version"] = "1.60.1",
							["build"] = "71204",
							["interface"] = 16001,
						},
						["addon"] = {
							["name"] = "Guildweaver",
							["version"] = "0.31.0",
						},
						["payloadSchemaVersion"] = 1,
						["payload"] = {
							["schemaVersion"] = 1,
							["observationId"] = "w:1791243105.1",
							["evidence"] = "loot_window",
							["attribution"] = "unattributed",
							["attributionReason"] = "source_unreadable",
							["source"] = {
								["kind"] = "unknown",
							},
							["outputs"] = {
								{
									["itemId"] = 5397,
									["name"] = "Defias-Hütchen 迪菲亚 데피아즈 𝔇",
									["qualityId"] = 2,
									["iconFileDataId"] = 133148,
									["quantity"] = 1,
									["isQuestItem"] = false,
								}, -- [1]
							},
							["context"] = {
								["instance"] = {
									["name"] = "Die Todesminen",
									["type"] = "party",
									["difficultyId"] = 1,
									["difficultyName"] = "Normal",
									["instanceId"] = 36,
								},
								["dungeonRun"] = {
									["runId"] = "run-7f3a",
								},
								["lootMethod"] = "group",
							},
							["capture"] = {
								["visibility"] = "visible_to_observer",
								["yieldBasis"] = "loot_window",
								["inspection"] = "partial",
								["partialReason"] = "unattributed",
								["slotCount"] = 1,
								["observedAt"] = 1791243105,
							},
						},
					},
				},
				["loot_roll:Player-5826-02A1B3C4:r:1791243084.4"] = {
					["kind"] = "event",
					["revision"] = 2,
					["updatedAt"] = 1791243084,
					["fingerprint"] = "e07d55c1",
					["envelope"] = {
						["schemaVersion"] = 1,
						["eventType"] = "loot_roll",
						["capturedAt"] = 1791243084,
						["characterId"] = "Player-5826-02A1B3C4",
						["installationId"] = "inst-3b9d2f",
						["realm"] = "Zul'jin",
						["region"] = "EU",
						["locale"] = "deDE",
						["gameBuild"] = {
							["version"] = "1.60.1",
							["build"] = "71204",
							["interface"] = 16001,
						},
						["addon"] = {
							["name"] = "Guildweaver",
							["version"] = "0.31.0",
						},
						["payloadSchemaVersion"] = 1,
						["payload"] = {
							["schemaVersion"] = 1,
							["rollKey"] = "Player-5826-02A1B3C4:r:1791243084.4",
							["evidence"] = "group_roll",
							["outcome"] = "won",
							["startedAt"] = 1791243084,
							["item"] = {
								["itemId"] = 5191,
								["itemKey"] = "5191",
								["name"] = "Kranichfeder-Gürtel",
								["qualityId"] = 3,
								["quantity"] = 1,
								["bindOnPickUp"] = false,
							},
							["acquired"] = {
								["basis"] = "chat_loot_self",
							},
							["context"] = {
								["instance"] = {
									["name"] = "Die Todesminen",
									["type"] = "party",
									["difficultyId"] = 1,
									["difficultyName"] = "Normal",
									["instanceId"] = 36,
								},
								["source"] = {
									["npcId"] = 639,
									["name"] = "Edwin van Cleef – Anführer der Defias",
									["basis"] = "loot_window_single_source",
									["role"] = "boss",
									["roleBasis"] = "atlas_npc_id",
								},
								["dungeonRun"] = {
									["runId"] = "run-7f3a",
								},
								["attribution"] = "loot_window_single_source",
								["encounter"] = {
									["id"] = 1609,
									["name"] = "Edwin van Cleef",
									["secondsSinceEnd"] = 4,
								},
							},
						},
					},
				},
			},
		},
	},
}
